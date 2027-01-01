import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { PlatformRole, RowOrigin, TraceContext } from '@wb/types';
import { Kysely, PostgresDialect, sql, type RawBuilder, type Transaction } from 'kysely';
import type { Pool } from 'pg';
import { types as pgTypes } from 'pg';
import { registerTx } from './metadata-cache';
import { PlatformError } from '../common/errors';
import { ReportPool, type ReportLock, type ReportSession, type ReportTransaction } from '../modules/reports/report-pool';
import { tryGetRequestContext, type Actor, type TenantContext } from '../common/request-context';
import { closeAfterCommit, openAfterCommit, runAfterCommit, type AfterCommitCallback } from './after-commit';
import { DdlPool, type DdlSession } from './ddl-pool';
import { maxLsn } from './lsn';
import { isPgError } from './pg-errors';
import { openPreCommit, runPreCommit } from './pre-commit';
import { bindTrace } from './trace-binding';
import { ReplicaRouter, type ReplicaReason } from './replica-router';
import { assertConfigWritable, readConfigLock } from './config-lock-check';
import type { DB } from './schema.generated';

/**
 * (Task 11, Review Focus 3/4) `pg`'s default parsers are wrong for what `row-mapper.ts` needs: `date` (OID 1082)
 * would build a LOCAL-midnight `Date`, which `toDateOnly` would then have to un-shift. Registering this here
 * (module load, process-global per `pg`) makes every connection of every pool in this process — including the
 * admin/test pool — return `date` as the raw `YYYY-MM-DD` text. `timestamptz` (OID 1184) is deliberately left at
 * `pg`'s default (`Date`): workspace/invitation code (Track K) does `Date` arithmetic on it, and `row-mapper.ts`
 * accepts a `Date` for timestamptz cells.
 */
pgTypes.setTypeParser(1082, (v) => v);

/** The single `pg.Pool` on `DATABASE_URL` (Supavisor, transaction mode). Provided by `DbModule`. */
export const PG_POOL = Symbol('PG_POOL');

/** (Rev 6, Task 12a) `MetricsService` (`addMetricsSink`) and test support (`apps/server/test/support/replica.ts`'s
 * `routingLog()`) both subscribe — kept out of the constructor to avoid a DI cycle (`MetricsService` already depends
 * on `DbService`). */
export interface DbReadMetricsSink {
  dbRead(target: 'replica' | 'primary', reason: ReplicaReason): void;
  dbReadRetry(): void;
}

// 02-interfaces.md §4
export interface TxOptions {
  /** Never `migration`: that origin is set only by `RowWriter`, behind a `MigrationWriteToken`. */
  origin?: Exclude<RowOrigin, 'migration'>;
  runId?: string;
  syncRunId?: string;
  invitationId?: string;
  /** (tracing) the trace this transaction belongs to (a worker passes the one from the message envelope); see `bindTrace`. */
  trace?: TraceContext;
}

interface TxSettings {
  role: 'wb_app' | 'wb_ddl';
  claims: Record<string, unknown>;
  actor: Actor | null;
  requestId: string;
  opts: TxOptions;
  /** withDdl only */
  ddl?: { tableId: string | null };
  /** (tracing) bound to the transaction in `#body`, read by `traceOf(tx)`. */
  trace?: TraceContext;
  /** (Rev 7 H2) withTenant/withDdl: record the commit LSN of a writing transaction in the request context. */
  trackLsn?: boolean;
  /** The workspace whose metadata cache this transaction may use (db/metadata-cache.ts); absent = the cache is bypassed. */
  cacheWorkspaceId?: string;
}

/** What one transaction body returns to its runner: the callback's value and whether the transaction wrote. */
interface TxOutcome<T> {
  result: T;
  wrote: boolean;
  /** The `afterCommit` callbacks the transaction registered; only the committed attempt's outcome is ever returned. */
  after: AfterCommitCallback[];
}

/** (Rev 7) every wrapper: a transaction left idle (e.g. held across an external call) is killed after 10 s. */
const IDLE_IN_TRANSACTION_TIMEOUT = '10s';
/** (Rev 7 H5) withDdl: DDL waits at most 3 s for a lock; a lock timeout or a deadlock (40P01) retries the whole callback. */
const DDL_LOCK_TIMEOUT = '3s';
/** (Rev 7 H5) withDdl: 1 attempt + 3 retries after `random(0, 250 × 2^n)` ms, then `ddl_lock_timeout`. */
const DDL_ATTEMPTS = 4;
const DDL_RETRY_BASE_MS = 250;
/** (Rev 7b F3) withDdl's session statement_timeout (autocommit DDL keeps DdlPool's default `0`). */
const DDL_STATEMENT_TIMEOUT = '30s';
/** SQLSTATE lock_not_available (lock_timeout expired). */
const LOCK_NOT_AVAILABLE = '55P03';
/** SQLSTATE deadlock_detected: Postgres rolled this transaction back to let the other one go on, so the callback is safe to run again. */
const DEADLOCK_DETECTED = '40P01';

/** Set while a wrapper's callback runs: `inTransaction()` (Rev 7 H1: `perform` must run with no transaction open). */
const TX_SCOPE = new AsyncLocalStorage<true>();

/**
 * True inside the callback of any `DbService` transaction wrapper (async-context based, so it follows awaits).
 * Known limit: a promise started inside a wrapper and not awaited keeps the store, so it still reads true after the
 * wrapper resolved.
 */
export const inTransaction = (): boolean => TX_SCOPE.getStore() === true;

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

/** (Track X) What the platform wrappers need of a request: the acting user and the request id. */
export interface PlatformTxContext {
  actor: Actor;
  requestId: string;
}

function requirePlatformUser(actor: Actor): Actor & { userId: string } {
  if (actor.kind !== 'user' || !actor.userId) throw new PlatformError('internal', 'platform transaction without a user actor');
  return actor as Actor & { userId: string };
}

/** `request.jwt.claims` for an actor: users act as `authenticated`; every other actor as the workspace's worker. */
function claimsFor(actor: Actor | null, workspaceId: string | null): Record<string, unknown> {
  if (actor?.kind === 'user') {
    // A user actor without an id must never fall through to the worker claims (full workspace access).
    if (!actor.userId) throw new PlatformError('internal', 'user actor without userId');
    // (Track X) a break-glass actor names its grant: `private.is_member` branch (c) admits only a read-only transaction
    if (actor.breakGlass) return { sub: actor.userId, role: 'authenticated', wb_bg: actor.breakGlass.grantId };
    return { sub: actor.userId, role: 'authenticated' };
  }
  if (workspaceId) return { role: 'wb_worker', workspace_id: workspaceId };
  return {};
}

/** The cache scope of a tenant transaction: its workspace, except for a break-glass actor (read-only grants are never cached). */
function cacheScope(actor: Actor, workspaceId: string): { cacheWorkspaceId?: string } {
  return !actor || actor.breakGlass ? {} : { cacheWorkspaceId: workspaceId };
}

/**
 * Every database access of the service goes through one of these wrappers. Each opens one transaction on the pooled
 * connection and first applies all transaction-local settings in ONE statement (`set_config(name, value, true)`,
 * i.e. `set local`): the role (`wb_app`, or `wb_ddl` for withDdl), `idle_in_transaction_session_timeout`,
 * `request.jwt.claims` and `wb.origin|actor|run_id|sync_run_id|request_id|invitation_id` (empty string when absent).
 * Nothing is set at session level, so nothing survives into the next transaction on the same pooled connection.
 * Work registered with `beforeCommit(tx, hook)` (`./pre-commit`) runs after the callback returns, just before `COMMIT`.
 * Work registered with `afterCommit(tx, fn)` (`./after-commit`) runs once after `COMMIT` (and after the LSN was recorded),
 * with the connection already released; dropped on rollback and on a retried attempt that did not commit.
 *
 * (Rev 7 H2) withTenant/withDdl inside a request check `txid_current_if_assigned()` as the last statement before
 * `COMMIT` and, only when the transaction wrote, read `pg_current_wal_lsn()` as a separate statement on the same
 * connection after `COMMIT` resolved (`lastCommitLsn()`).
 * (Rev 7b F3) withDdl runs on the session-mode `DdlPool`, never on the transaction pool.
 * (Rev 7 H10) there is deliberately no `kysely` property: tests get raw Kysely through `DB_KYSELY` (test/support/db.ts).
 */
@Injectable()
export class DbService {
  readonly #db: Kysely<DB>;
  readonly #ddl: DdlPool;
  readonly #router: ReplicaRouter<Pool>;
  readonly #replicaKysely = new Map<string, Kysely<DB>>();
  readonly #logger = new Logger('DbService');
  #metricsSinks: DbReadMetricsSink[] = [];

  readonly #reports: ReportPool | undefined;

  constructor(@Inject(PG_POOL) pool: Pool, @Inject(DdlPool) ddl: DdlPool, @Optional() router?: ReplicaRouter<Pool>, @Optional() reports?: ReportPool) {
    this.#reports = reports;
    // The pools belong to DbModule (ended on shutdown); this Kysely is never destroyed.
    this.#db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
    this.#ddl = ddl;
    // (test convenience) `new DbService(pool, ddl)` with no router behaves as "no replica configured".
    this.#router = router ?? new ReplicaRouter<Pool>({ primaryPool: pool });
  }

  /**
   * (Rev 6, Task 12a) `MetricsService` wires itself in here after construction (it already depends on `DbService`);
   * test support (`routingLog()`) adds its own observer independently. Returns an unsubscribe function.
   */
  addMetricsSink(sink: DbReadMetricsSink): () => void {
    this.#metricsSinks.push(sink);
    return () => {
      this.#metricsSinks = this.#metricsSinks.filter((s) => s !== sink);
    };
  }

  /**
   * (Rev 6 / Rev 7 H2) The highest commit LSN of the current request's writing withTenant/withDdl transactions, read
   * after `COMMIT`; null when the request wrote nothing (or outside a request).
   */
  lastCommitLsn(): string | null {
    return tryGetRequestContext()?.lastCommitLsn ?? null;
  }

  /** (Task 6b) Is the caller inside a transaction wrapper's callback? Engine `perform` asserts false. */
  inTransaction(): boolean {
    return inTransaction();
  }

  /**
   * No workspace (e.g. "my workspaces"): claims `{sub, role: 'authenticated'}`. The optional `opts` (additive to §4) carries
   * `invitationId` for K's invitation accept (`wb.invitation_id`, read by `private.can_join`).
   */
  async withUser<T>(actor: Actor, requestId: string, fn: (tx: Transaction<DB>) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    return this.#run({ role: 'wb_app', claims: claimsFor(actor, null), actor, requestId, opts }, fn);
  }

  async withTenant<T>(ctx: TenantContext, fn: (tx: Transaction<DB>) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    const rc = tryGetRequestContext();
    // (Track X) a break-glass transaction is read-only and never writes: it does not turn the request into a write request
    if (rc && !ctx.actor.breakGlass) rc.usedWriteTx = true; // (Rev 6) withTenantRead in the same request always uses the primary from here on
    return this.#run(
      { role: 'wb_app', claims: claimsFor(ctx.actor, ctx.workspaceId), actor: ctx.actor, requestId: ctx.requestId, opts, trackLsn: true, trace: ctx.trace ?? rc?.trace, ...cacheScope(ctx.actor, ctx.workspaceId) },
      rc?.configWrite && !ctx.actor.breakGlass ? async (tx) => { await assertConfigWritable(tx, ctx.workspaceId); return fn(tx); } : fn,
    );
  }

  /**
   * (Rev 6, decision X6, Task 12a) Read-only: `begin read only` with exactly `withTenant`'s settings, on the replica
   * `ReplicaRouter.pick(minLsn, {workspaceId})` returns, else the primary. Never inside a write request (`withTenant`
   * already used in this request forces the primary, spec §2.12.1 "never: any read inside a write request").
   * A connection/server error on the replica before `fn` resolves — not a `PlatformError`, not `57014`
   * (`statement_timeout`), not a permission/RLS error — takes the replica out of rotation and retries `fn` once on the
   * primary (reads are idempotent). `opts.primary` forces the primary (no pick, no replica, no lag).
   */
  async withTenantRead<T>(ctx: TenantContext, fn: (tx: Transaction<DB>) => Promise<T>, opts: { minLsn?: string | null; snapshot?: boolean; primary?: boolean } = {}): Promise<T> {
    const rc = tryGetRequestContext();
    const s: TxSettings = { role: 'wb_app', claims: claimsFor(ctx.actor, ctx.workspaceId), actor: ctx.actor, requestId: ctx.requestId, opts: {}, ...cacheScope(ctx.actor, ctx.workspaceId) };
    // a replica may lag the commit that invalidated the cache: only a primary read may use (or fill) it
    const { cacheWorkspaceId: _unused, ...uncached } = s;
    void _unused;
    const route = rc?.requestId ?? ctx.requestId;

    // `primary`: a caller that cannot tolerate a lagging read (a plan worker, which has no request to carry a minLsn) never picks a replica
    if (opts.primary) {
      this.#logger.debug(`withTenantRead ${JSON.stringify({ route, target: 'primary', reason: 'forced', retried: false })}`);
      return this.#readTx(this.#db, s, fn, opts.snapshot);
    }

    if (rc?.usedWriteTx && !ctx.actor.breakGlass) {
      this.#logger.debug(`withTenantRead ${JSON.stringify({ route, target: 'primary', reason: 'write_request', retried: false })}`);
      return this.#readTx(this.#db, s, fn, opts.snapshot);
    }

    const minLsn = opts.minLsn !== undefined ? opts.minLsn : (rc?.minLsn ?? null);
    const p = await this.#router.pick(minLsn, { workspaceId: ctx.workspaceId, ...(ctx.actor.breakGlass ? { breakGlass: true } : {}) });
    for (const sink of this.#metricsSinks) sink.dbRead(p.target, p.reason);
    this.#logger.debug(`withTenantRead ${JSON.stringify({ route, target: p.target, replicaId: p.replicaId, reason: p.reason, retried: false })}`);

    if (p.target === 'primary') return this.#readTx(this.#db, s, fn, opts.snapshot);

    try {
      return await this.#readTx(this.#kyselyForReplica(p.pool, p.replicaId!), uncached, fn, opts.snapshot);
    } catch (err) {
      if (!isRetryableReplicaError(err)) throw err;
      this.#router.markDown(p.replicaId!, 'unhealthy');
      for (const sink of this.#metricsSinks) sink.dbReadRetry();
      this.#logger.debug(
        `withTenantRead ${JSON.stringify({ route, target: 'primary', replicaId: p.replicaId, reason: 'unhealthy', retried: true })}`,
      );
      return this.#readTx(this.#db, s, fn, opts.snapshot); // one retry on the primary; reads are idempotent
    }
  }

  /** System work for one workspace: claims `{role: 'wb_worker', workspace_id}` (private.is_member accepts it). */
  async withWorker<T>(workspaceId: string, requestId: string, fn: (tx: Transaction<DB>) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    return this.#run({ role: 'wb_app', claims: claimsFor(null, workspaceId), actor: null, requestId, opts, trace: opts.trace, cacheWorkspaceId: workspaceId }, fn);
  }

  /**
   * (Track X, 02 §12.4) A platform request that names no workspace (guard role read, members, workspace list, denied audit): claims
   * `{sub, role: 'authenticated'}` exactly like `withUser`, so `private.platform_role()` and every `private.platform_*` helper
   * see the caller. The caller must be a user actor.
   */
  async withPlatform<T>(ctx: PlatformTxContext, fn: (tx: Transaction<DB>) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    return this.#run({ role: 'wb_app', claims: claimsFor(requirePlatformUser(ctx.actor), null), actor: ctx.actor, requestId: ctx.requestId, opts }, fn);
  }

  /**
   * (Track X, 02 §12.4) A platform action on one workspace: claims `{role: 'wb_worker', workspace_id: ws, sub, wb_platform: true}`
   * (worker access to that single workspace, plus the admin's `sub` so the actor is recorded), and the first statement is
   * `private.platform_assert(minRole)`, so Postgres re-checks the rank before `fn` runs: a caller below `minRole` fails with
   * `42501` and nothing else executes.
   */
  async withPlatformWorker<T>(ctx: PlatformTxContext, workspaceId: string, minRole: PlatformRole, fn: (tx: Transaction<DB>) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    const actor = requirePlatformUser(ctx.actor);
    const claims = { role: 'wb_worker', workspace_id: workspaceId, sub: actor.userId, wb_platform: true };
    return this.#run({ role: 'wb_app', claims, actor, requestId: ctx.requestId, opts, trackLsn: true }, async (tx) => {
      await sql`select private.platform_assert(${minRole})`.execute(tx);
      return fn(tx);
    });
  }

  /**
   * DDL on a workspace's `data_<ws>` schema as `wb_ddl`, serialised per table by
   * `pg_advisory_xact_lock(hashtextextended(tableId, 0))` (RowWriter takes it shared). (Rev 7b F3) Runs on a
   * `DdlPool` session (session-mode connection, `statement_timeout` 30 s), never on the transaction pool.
   * (Rev 7 H5) `lock_timeout` 3 s; a lock timeout (55P03) rolls back and retries the whole `fn` up to 3 more times
   * after `random(0, 250 × 2^n)` ms, then throws `ddl_lock_timeout` (PT503) with `{attempts: 4}`. Other errors are
   * not retried.
   */
  async withDdl<T>(ctx: TenantContext, tableId: string | null, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    const rc = tryGetRequestContext();
    if (ctx.actor.breakGlass) throw new PlatformError('break_glass_read_only', 'Break-glass access is read-only');
    if (rc) rc.usedWriteTx = true; // (Rev 6) DDL too forces withTenantRead to the primary for the rest of this request
    const s: TxSettings = {
      role: 'wb_ddl',
      claims: claimsFor(ctx.actor, ctx.workspaceId),
      actor: ctx.actor,
      requestId: ctx.requestId,
      opts: {},
      ddl: { tableId },
      trackLsn: true,
      cacheWorkspaceId: ctx.workspaceId,
      trace: ctx.trace ?? rc?.trace,
    };
    const track = this.#tracking(s);
    const body: typeof fn = rc?.configWrite
      ? async (tx) => {
          await assertConfigWritable(tx, ctx.workspaceId, () => this.withTenantRead(ctx, (r) => readConfigLock(r, ctx.workspaceId), { primary: true }));
          return fn(tx);
        }
      : fn;
    const { result, after } = await this.#ddl.withSession(
      { requestId: ctx.requestId, lockTimeout: DDL_LOCK_TIMEOUT, statementTimeout: DDL_STATEMENT_TIMEOUT },
      async (session) => {
        for (let attempt = 1; ; attempt++) {
          try {
            // a retry re-runs `fn` on a fresh transaction: the callbacks of an attempt that rolled back died with it
            const { result, wrote, after } = await session.transaction((tx) => this.#body(tx, s, body, track));
            if (wrote) await this.#recordLsn(ddlLsnReader(session));
            return { result, after };
          } catch (err) {
            if (!(isPgError(err) && (err.code === LOCK_NOT_AVAILABLE || err.code === DEADLOCK_DETECTED))) throw err;
            if (attempt >= DDL_ATTEMPTS) {
              const report = tableId ? await this.#busyReport(ctx, tableId) : null;
              throw new PlatformError(
                'ddl_lock_timeout',
                report ? `The table is busy: report "${report.key}" is ${report.refreshStatus === 'running' ? 'being built or refreshed' : 'reading it'}; try again in a few minutes.` : 'The table is busy; try again',
                report ? { attempts: attempt, report } : { attempts: attempt },
              );
            }
            await sleep(Math.random() * DDL_RETRY_BASE_MS * 2 ** (attempt - 1));
          }
        }
      },
    );
    await runAfterCommit(after, ctx.requestId); // the DDL session is back in the pool
    return result;
  }

  /**
   * (Track AN Task 26) The report that most likely holds a DDL lock on the table: one that reads it (`private.report_column_refs`), a
   * report with a queued or running build or refresh first. Best effort: a failed lookup leaves the plain `ddl_lock_timeout`.
   */
  async #busyReport(ctx: TenantContext, tableId: string): Promise<{ id: string; key: string; name: string; refreshId: string | null; refreshStatus: string | null } | null> {
    try {
      return await this.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => {
        const r = await sql<{ id: string; key: string; name: string; refresh_id: string | null; refresh_status: string | null }>`
          select c.report_id::text as id, c.report_key as key, c.report_name as name, f.id::text as refresh_id, f.status as refresh_status
            from private.report_column_refs c
            left join public.report_refreshes f on f.workspace_id = c.workspace_id and f.report_id = c.report_id and f.status in ('queued', 'running')
           where c.workspace_id = ${ctx.workspaceId}::uuid and c.table_id = ${tableId}::uuid and c.column_id is null
           order by coalesce(f.status = 'running', false) desc, (f.id is null), c.report_key limit 1`.execute(tx);
        const row = r.rows[0];
        return row ? { id: row.id, key: row.key, name: row.name, refreshId: row.refresh_id, refreshStatus: row.refresh_status } : null;
      });
    } catch {
      return null;
    }
  }

  /**
   * (Track AN Task 22, additive) Report work (populate, refresh, EXPLAIN, analyze) as `wb_ddl` on the dedicated 2-connection
   * `ReportPool`: one transaction with `lock_timeout` 3 s, `statement_timeout` 600 s and the transaction-local
   * `wb.report_ws = <ws uuid>` that the `report_refresh` policies read. Never inside another wrapper's callback (it takes its own connection).
   */
  withReportSession<T>(workspaceId: string, fn: (s: ReportSession) => Promise<T>, opts?: { acquireTimeoutMs?: number }): Promise<T> {
    return this.#reportPool().withSession(workspaceId, fn, opts);
  }

  /** (Task 22) `pg_try_advisory_lock` for the workspace's report work on one `ReportPool` connection, released in `finally`; `run` opens report transactions on it. */
  tryReportWorkspaceLock<T>(workspaceId: string, fn: (run: ReportTransaction) => Promise<T>): Promise<ReportLock<T>> {
    return this.#reportPool().tryWorkspaceLock(workspaceId, fn);
  }

  #reportPool(): ReportPool {
    if (!this.#reports) throw new PlatformError('internal', 'ReportPool is not configured');
    return this.#reports;
  }

  /**
   * (N-1) Cross-workspace queue work only — the outbox helpers (`private.queue_outbox_depths`) and readiness: `wb_app` with claims `{}`, no actor, every `wb.*`
   * setting empty except `wb.request_id`. `private.is_member` is false for every workspace, so every tenant table
   * reads empty (and `JobsService.enqueue` refuses); `public.queue_outbox` has a tenant wall too, so only the `private.*` definer helpers see across workspaces.
   */
  async withQueue<T>(requestId: string, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.#run({ role: 'wb_app', claims: {}, actor: null, requestId, opts: {} }, fn);
  }

  async #run<T>(s: TxSettings, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    if (!this.#tracking(s)) {
      const { result, after } = await this.#db.transaction().execute((tx) => this.#body(tx, s, fn, false));
      await runAfterCommit(after, s.requestId);
      return result;
    }
    // One connection for the transaction and the LSN read after COMMIT; the afterCommit callbacks run once it is released.
    const { result, after } = await this.#db.connection().execute(async (conn) => {
      const { result, wrote, after } = await conn.transaction().execute((tx) => this.#body(tx, s, fn, true));
      if (wrote) await this.#recordLsn(async () => (await sql<{ lsn: string }>`select pg_current_wal_lsn()::text as lsn`.execute(conn)).rows[0]?.lsn);
      return { result, after };
    });
    await runAfterCommit(after, s.requestId);
    return result;
  }

  /** The LSN is kept in the request context, so it is only tracked inside one. */
  #tracking(s: TxSettings): boolean {
    return s.trackLsn === true && tryGetRequestContext() !== undefined;
  }

  async #body<T>(tx: Transaction<DB>, s: TxSettings, fn: (tx: Transaction<DB>) => Promise<T>, track: boolean): Promise<TxOutcome<T>> {
    openPreCommit(tx);
    openAfterCommit(tx, s.requestId);
    if (s.cacheWorkspaceId) registerTx(tx, { workspaceId: s.cacheWorkspaceId, role: s.role });
    if (s.trace) bindTrace(tx, s.trace);
    try {
      // (Track X) a break-glass transaction is read-only before anything else runs (Postgres refuses every write with 25006)
      if (s.actor?.breakGlass) await sql`set transaction read only`.execute(tx);
      await settingsStatement(s).execute(tx);
      const result = await TX_SCOPE.run(true, () => fn(tx));
      // (Task 13a) hooks registered with beforeCommit (e.g. the queue_ready flag insert) run last, before COMMIT
      await runPreCommit(tx, result);
      if (!track) return { result, wrote: false, after: closeAfterCommit(tx) };
      // (Rev 7 H2) did this transaction write? Checked after every hook, as the last statement before COMMIT.
      const r = await sql<{ wrote: boolean }>`select txid_current_if_assigned() is not null as wrote`.execute(tx);
      return { result, wrote: r.rows[0]?.wrote === true, after: closeAfterCommit(tx) };
    } catch (err) {
      closeAfterCommit(tx); // rolled back: a handler still holding `tx` must not register on it (afterCommit throws `internal`)
      throw err;
    }
  }

  /** Reads the LSN after COMMIT; a failure is logged and leaves it unset (the request already committed). */
  async #recordLsn(read: () => Promise<string | undefined>): Promise<void> {
    const rc = tryGetRequestContext();
    if (!rc) return;
    try {
      const lsn = await read();
      const best = maxLsn(rc.lastCommitLsn, lsn);
      if (best) rc.lastCommitLsn = best;
    } catch (err) {
      this.#logger.warn(`lastCommitLsn read failed (request ${rc.requestId}): ${(err as Error).message}`);
    }
  }

  /** `begin read only` (with `snapshot`: `isolation level repeatable read`) + the settings statement, no pre-commit hooks and no LSN tracking (a read never writes). */
  async #readTx<T>(db: Kysely<DB>, s: TxSettings, fn: (tx: Transaction<DB>) => Promise<T>, snapshot = false): Promise<T> {
    // `snapshot`: one snapshot for the whole transaction (repeatable read), for a read that must answer from a single moment (the config export)
    const builder = db.transaction().setAccessMode('read only');
    const { result, after } = await (snapshot ? builder.setIsolationLevel('repeatable read') : builder)
      .execute(async (tx) => {
        openAfterCommit(tx, s.requestId);
        if (s.cacheWorkspaceId) registerTx(tx, { workspaceId: s.cacheWorkspaceId, role: s.role });
        try {
          await settingsStatement(s).execute(tx);
          const result = await TX_SCOPE.run(true, () => fn(tx));
          return { result, after: closeAfterCommit(tx) };
        } catch (err) {
          closeAfterCommit(tx); // rolled back: see #body
          throw err;
        }
      });
    await runAfterCommit(after, s.requestId);
    return result;
  }

  /** One Kysely per replica pool, cached (the pool itself belongs to `ReplicaRouter`/`DbModule`; never ended here). */
  #kyselyForReplica(pool: Pool, replicaId: string): Kysely<DB> {
    let k = this.#replicaKysely.get(replicaId);
    if (!k) {
      k = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
      this.#replicaKysely.set(replicaId, k);
    }
    return k;
  }
}

/** The post-commit LSN read on a DDL session (same connection, role-asserted like every session statement). */
function ddlLsnReader(session: DdlSession): () => Promise<string | undefined> {
  return async () => (await session.exec<{ lsn: string }>('select pg_current_wal_lsn()::text as lsn'))[0]?.lsn;
}

/** SQLSTATEs that mean the server/connection is unavailable: class 08, admin/crash shutdown, cannot-connect-now, and
 * `40001` (a serialization failure on a replica is a recovery conflict). */
const CONNECTION_SQLSTATE_RE = /^(08|57P0[123]$|40001$)/;
/** Node socket error codes of a dead or unreachable connection. */
const SOCKET_ERROR_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND']);
/** node-postgres messages of a dead connection that carry no code. */
const CONNECTION_MESSAGE_RE = /connection terminated|client has encountered a connection error/i;

/**
 * (Rev 6, Task 12a) Only a connection-class failure on a replica is worth one retry on the primary (and marking the
 * replica down): SQLSTATE class `08`, `57P01/02/03`, `40001`, a node socket error, or a node-postgres "connection
 * terminated"/"connection error". Anything else thrown by `fn` (a `PlatformError`, TypeError, ZodError, `57014`,
 * permission/RLS errors, constraint violations) is the handler's own answer and propagates without a retry.
 */
function isRetryableReplicaError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof PlatformError) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (isPgError(err)) return CONNECTION_SQLSTATE_RE.test(code);
    if (SOCKET_ERROR_CODES.has(code)) return true;
  }
  return CONNECTION_MESSAGE_RE.test(err.message);
}

/** The one statement that applies every transaction-local setting (exported for unit tests). */
export function settingsStatement(s: TxSettings): RawBuilder<unknown> {
  const o = s.opts;
  const parts: RawBuilder<unknown>[] = [
    sql`set_config('role', ${s.role}, true)`,
    sql`set_config('idle_in_transaction_session_timeout', ${IDLE_IN_TRANSACTION_TIMEOUT}, true)`,
    sql`set_config('request.jwt.claims', ${JSON.stringify(s.claims)}, true)`,
    sql`set_config('wb.origin', ${o.origin ?? ''}, true)`,
    sql`set_config('wb.actor', ${s.actor?.userId ?? ''}, true)`,
    sql`set_config('wb.run_id', ${o.runId ?? ''}, true)`,
    sql`set_config('wb.sync_run_id', ${o.syncRunId ?? ''}, true)`,
    sql`set_config('wb.rule_ref', '', true)`,
    sql`set_config('wb.skip_history', '', true)`,
    sql`set_config('wb.request_id', ${s.requestId}, true)`,
    sql`set_config('wb.invitation_id', ${o.invitationId ?? ''}, true)`,
    // (tracing) the ledger tables default trace_id to this (private.current_trace()): a row written here joins the trace
    sql`set_config('wb.trace_id', ${s.trace?.traceId ?? ''}, true)`,
  ];
  if (s.ddl) {
    parts.push(sql`set_config('lock_timeout', ${DDL_LOCK_TIMEOUT}, true)`);
    // strict function: a null tableId takes no lock
    parts.push(sql`pg_advisory_xact_lock(hashtextextended(${s.ddl.tableId}::text, 0))`);
  }
  return sql`select ${sql.join(parts)}`;
}
