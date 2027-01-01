import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { isUuid, type QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { COMMIT_LSN, type CommitLsnPort } from '../../../common/db/commit-lsn.port';
import { ReplicaRouter } from '../../../db/replica-router';
import { PlatformError } from '../../../common/errors';
import { systemContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import type { FinishRetry } from '../../jobs/finish-retry';
import { RetryLaterError } from '../../jobs/retry-later.error';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import { writeDdlAudit } from '../ddl-audit';
import { TableCatalog } from '../table-catalog';
import type { PhysicalColumnDTO } from '../table-catalog';
import { uniqueModeOf } from './column-types';
import { uniqueViolators, VIOLATOR_LIMIT } from './constraints';
import { indexSql, uniqueIndexSql } from './ddl-builder';
import { DdlExecutor, withRole } from './ddl-executor';
import { constraintName, indexName, quoteIdent, type TableNames, uuidHex } from './physical';
import { SwapGuard } from './swap-guard';

// Task 15a (Rev 7 H5, Rev 7b F3/F11): the `build_index` consumer on `wb_maintenance`. Indexes of a column added to (or
// made unique on) a table WITH rows are not built inside the DDL request: the request commits the metadata with
// `index_status = 'pending'` and enqueues one `build_index` per column; this handler builds them with
// `CREATE [UNIQUE] INDEX CONCURRENTLY` through the session-mode DDL pool (never inside a transaction), then, for an
// exact-mode unique column, attaches the unique index as a constraint (`ADD CONSTRAINT … USING INDEX`) around a
// `ddl_in_progress` flag that keeps reads on the primary until replicas replayed the attach.
//
// N's three-phase `QueueHandler` (modules/jobs/three-phase.ts): `prepare` (tx) -> `perform` (NO transaction) -> `finish`
// (tx, may return FinishRetry), `@QueueConsumer('wb_maintenance', {kinds: ['build_index']})`. Idempotent: every
// statement is `if not exists` / re-checkable, so a redelivery of an in-flight attempt performs again.

export const BUILD_INDEX_KIND = 'build_index';

export interface IndexSpec {
  /** Unqualified index name (`ix_<hex>_{b|trgm|gin}` or `ux_<hex>`). */
  name: string;
  /** `create [unique] index concurrently if not exists "<name>" on "data_<ws>"."t_<table>" …` */
  sql: string;
  unique: boolean;
}

export interface BuildIndexPayload {
  tableId: string;
  columnId: string;
  /**
   * The column type the specs were built for. A later `changeColumnType` enqueues a newer job for the new type, so a
   * delivery that finds another type is stale and does nothing (it must not build the old type's statements).
   */
  type: string;
  indexes: IndexSpec[];
}

const CREATE_RE = /^create (unique )?index concurrently ("[a-z0-9_]{1,63}") on /;

/**
 * `ddl-builder`'s `create [unique] index concurrently "<name>" on …` statements as job specs: the same statement with
 * `if not exists` (a redelivery after a completed build is a no-op) and the index name/uniqueness read back from it.
 */
export function toIndexSpecs(stmts: readonly string[]): IndexSpec[] {
  return stmts.map((stmt) => {
    const m = CREATE_RE.exec(stmt);
    if (!m) throw new Error(`not a concurrent create index statement: ${stmt}`);
    return {
      name: (m[2] as string).slice(1, -1),
      unique: m[1] !== undefined,
      sql: stmt.replace(/^create (unique )?index concurrently /, (_all, u: string | undefined) => `create ${u ?? ''}index concurrently if not exists `),
    };
  });
}

/**
 * The `build_index` specs of a column in its CURRENT state: its per-type indexes, plus the unique index when `unique`.
 * `prepare` rebuilds the statements from the column metadata with this (the payload's `sql` is never executed).
 */
export function buildIndexSpecs(table: TableNames, col: PhysicalColumnDTO): IndexSpec[] {
  return toIndexSpecs([
    ...indexSql(table, col, { concurrently: true }),
    ...(col.unique ? uniqueIndexSql(table, col, { concurrently: true }) : []),
  ]);
}

/** Timings of the attach; tests shorten them (production: N's router caches the flag <= 1 s; replay polled 250 ms for 30 s). */
export interface IndexBuilderConfig {
  flagWaitMs: number;
  replayPollMs: number;
  replayTimeoutMs: number;
}

/** Test seams (mutable on the instance; production code never sets them). */
export interface IndexBuilderHooks {
  /** After each `create index` statement of `perform` completed. */
  afterStatement?(spec: IndexSpec): Promise<void>;
  /** After `SwapGuard.begin` committed, before the wait and the attach. */
  afterFlag?(): Promise<void>;
  /** After the `ADD CONSTRAINT` transaction committed, before the replay poll. */
  afterAttach?(): Promise<void>;
}

const DEFAULT_CONFIG: IndexBuilderConfig = { flagWaitMs: 1_100, replayPollMs: 250, replayTimeoutMs: 30_000 };
const STAGGER_RETRY_SECONDS = 5;
const REPLAY_RETRY_SECONDS = 10;

interface Prepared extends PreparedBase {
  workspaceId: string;
  /** The table's stored schema and name, read in `prepare`. */
  schema: string;
  table: string;
  tableId: string;
  columnId: string;
  /** The column type this build is for (`BuildIndexPayload.type`). */
  type: string;
  requestId: string;
  /** INVALID leftovers to drop before their (re)create. */
  drop: string[];
  /** Specs still to create. */
  create: IndexSpec[];
  /** The exact-mode unique attach of this job: `null` = none; `done` = the constraint exists already (only the wait remains). */
  attach: { index: string; constraint: string; done: boolean } | null;
}

type BuildResult =
  | { status: 'ok'; flagged: boolean; replayed: boolean }
  | { status: 'unique_failed'; index: string }
  /** The column's type (or unique flag) changed after `prepare`: a newer job owns it; nothing is marked. */
  | { status: 'stale'; flagged: boolean };

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
const pgCode = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

/** Hash of the message's request (not of the shrinking to-do list), so it stays the same across redeliveries of one job. */
function requestHashOf(p: BuildIndexPayload): string {
  return createHash('sha256').update(JSON.stringify({ tableId: p.tableId, columnId: p.columnId, type: p.type, indexes: p.indexes.map((s) => s.name).sort() })).digest('hex');
}

/**
 * Every statement of the payload is a `create [unique] index concurrently if not exists "<name>" on <rel> ` of THIS column's
 * indexes: `rel` is the quoted `"schema"."table"` the consumer read from the stored names (never recomputed from ids), the
 * name stays `(ix|ux)_<column hex>[_b|_trgm|_gin]`. Throws `internal` on any other statement.
 */
export function assertIndexSpecs(columnId: string, indexes: readonly IndexSpec[], rel: string): void {
  const hex = uuidHex(columnId);
  for (const s of indexes) {
    const okName = new RegExp(`^(ix|ux)_${hex}(_(b|trgm|gin))?$`).test(s?.name ?? '');
    const okSql =
      typeof s?.sql === 'string' &&
      !s.sql.includes(';') &&
      s.sql.startsWith(`create ${s.unique ? 'unique ' : ''}index concurrently if not exists ${quoteIdent(s.name)} on ${rel} `);
    if (!okName || !okSql || (s.unique && s.name !== indexName(hex, 'ux'))) throw new PlatformError('internal', `build_index: refused statement for ${String(s?.name)}`);
  }
}

/** `perWorkspaceConcurrency: 1`: one DDL job per workspace at a time (the swap slot is per workspace anyway). */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [BUILD_INDEX_KIND], perWorkspaceConcurrency: 1 })
export class IndexBuilder implements QueueHandler<Prepared, BuildResult> {
  config: IndexBuilderConfig = { ...DEFAULT_CONFIG };
  hooks: IndexBuilderHooks = {};
  /**
   * Attach commit LSNs kept between deliveries of the same process. Not durable: a redelivery elsewhere (or after a
   * restart) waits for the primary's CURRENT WAL position instead (`#lsnBound`), a later LSN and so a safe bound.
   */
  readonly #attachLsn = new Map<string, string>();

  constructor(
    private readonly db: DbService,
    private readonly ddl: DdlExecutor,
    private readonly catalog: TableCatalog,
    private readonly swap: SwapGuard,
    private readonly router: ReplicaRouter,
    @Inject(COMMIT_LSN) private readonly commitLsn: CommitLsnPort,
  ) {}

  /** The payload, checked against the message: ids are uuids. (`assertIndexSpecs` checks the statements against the stored table.) */
  #payload(msg: QueueMessage): BuildIndexPayload {
    const p = msg.payload as Partial<BuildIndexPayload> | null;
    if (!p || !isUuid(p.tableId ?? '') || !isUuid(p.columnId ?? '') || typeof p.type !== 'string' || !Array.isArray(p.indexes)) {
      throw new PlatformError('internal', 'build_index: malformed payload');
    }
    return { tableId: (p.tableId as string).toLowerCase(), columnId: (p.columnId as string).toLowerCase(), type: p.type as string, indexes: p.indexes };
  }

  async prepare(tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext): Promise<Prepared | null> {
    const p = this.#payload(msg);
    const ws = msg.workspaceId;
    const col = await withRole(tx, 'wb_app', async () =>
      (
        await sql<{ type: string; unique: boolean; index_status: string }>`
          select type, "unique", index_status from public.data_columns
          where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid and table_id = ${p.tableId}::uuid and deleted_at is null
          for update`.execute(tx)
      ).rows[0],
    );
    if (!col || (col.index_status !== 'pending' && col.index_status !== 'building')) return null;
    if (col.type !== p.type) return null; // stale: changeColumnType since; the job it queued builds the new type's indexes
    const { meta, column } = await this.catalog.loadByColumn(tx, p.columnId, { workspaceId: ws });
    const schema = meta.schema;
    const table = meta.physicalName;
    const rel = `${quoteIdent(schema)}.${quoteIdent(table)}`; // the stored names
    assertIndexSpecs(p.columnId, p.indexes, rel);
    if ((await sql<{ reg: string | null }>`select to_regclass(${rel}) reg`.execute(tx)).rows[0]?.reg == null) return null; // purged
    await withRole(tx, 'wb_app', async () => {
      await sql`update public.data_columns set index_status = 'building', updated_at = now() where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid`.execute(tx);
    });

    // The statements come from the column metadata, never from the payload (which only names the indexes to build):
    // nothing a job row carries is executed as SQL. Unique turned off since → the unique index is not built.
    const wanted = new Set(p.indexes.map((s) => s.name));
    const specs = buildIndexSpecs(meta, column).filter((s) => wanted.has(s.name));
    const existing = new Map(
      (
        await sql<{ relname: string; indisvalid: boolean }>`
          select c.relname, i.indisvalid from pg_catalog.pg_index i
          join pg_catalog.pg_class c on c.oid = i.indexrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = ${schema} and c.relname = any(${[...specs.map((s) => s.name), constraintName(p.columnId, 'uq')]}::text[])`.execute(tx)
      ).rows.map((r) => [r.relname, r.indisvalid] as const),
    );

    // Only an exact-mode unique column is attached as a constraint (`USING INDEX` takes plain column indexes only).
    const uniqueSpec = specs.find((s) => s.unique);
    const uq = constraintName(p.columnId, 'uq');
    const attached = existing.has(uq); // the index took the constraint's name on attach
    const attach = uniqueSpec && uniqueModeOf(col.type) === 'exact' ? { index: uniqueSpec.name, constraint: uq, done: attached } : null;

    const drop: string[] = [];
    const create: IndexSpec[] = [];
    for (const s of specs) {
      if (attach?.done && s.unique) continue;
      const valid = existing.get(s.name);
      if (valid === true) continue;
      if (valid === false) drop.push(s.name);
      create.push(s);
    }
    return { requestHash: requestHashOf(p), idempotent: true, workspaceId: ws, schema, table, tableId: p.tableId, columnId: p.columnId, type: p.type, requestId: ctx.requestId, drop, create, attach };
  }

  async perform(prepared: Prepared, ctx: PerformContext): Promise<BuildResult> {
    const { workspaceId: ws, tableId, columnId, attach } = prepared;
    const { schema: schemaName } = prepared;
    const schema = quoteIdent(schemaName);
    const dropIndex = (name: string) => this.ddl.autocommit(`drop index concurrently if exists ${schema}.${quoteIdent(name)}`, ctx.requestId);

    for (const name of prepared.drop) await dropIndex(name);
    for (const spec of prepared.create) {
      // a changeColumnType between prepare (or the previous statement) and this one makes the statement stale;
      // unique turned off since: skip the unique index (setUnique(false) dropped it or will)
      const now = await this.db.withWorker(ws, ctx.requestId, (tx) => this.#columnIn(tx, ws, columnId));
      if (now === null || now.type !== prepared.type) return { status: 'stale', flagged: false };
      if (spec.unique && !now.unique) continue;
      try {
        await this.ddl.autocommit(spec.sql, ctx.requestId);
      } catch (err) {
        if (spec.unique && pgCode(err) === '23505') {
          await dropIndex(spec.name).catch(() => undefined); // the failed concurrent build left an INVALID index
          return { status: 'unique_failed', index: spec.name };
        }
        throw err;
      }
      await this.hooks.afterStatement?.(spec);
    }

    if (!attach) return { status: 'ok', flagged: false, replayed: true };

    const tenant = systemContext(ws, ctx.requestId);
    if (!attach.done) {
      // (1) take the workspace's swap slot in its own short transaction; another table mid-swap/attach -> stagger
      const granted = await this.db.withWorker(ws, ctx.requestId, (tx) => this.swap.begin(tx, tenant, tableId));
      if (!granted) throw new RetryLaterError(STAGGER_RETRY_SECONDS, 'ddl_swap_staggered', { countsAsAttempt: false });
      await this.hooks.afterFlag?.();
      // (2) the router caches the flag <= 1 s: reads of the workspace are on the primary before the ACCESS EXCLUSIVE lock
      await sleep(this.config.flagWaitMs);
      // (3) one withDdl under the table's exclusive advisory lock (lock_timeout 3 s)
      const t = `${schema}.${quoteIdent(prepared.table)}`;
      const outcome = await this.db.withDdl(tenant, tableId, async (tx) => {
        // under the table's exclusive advisory lock, which changeColumnType/setUnique also take: re-check the column
        const now = await this.#columnIn(tx, ws, columnId);
        if (now === null || now.type !== prepared.type) return 'stale' as const;
        if (!now.unique) return 'skipped' as const;
        // another job of this table may have cleared the flag since `begin` (the flag is per table): take it again
        if (!(await this.swap.holds(tx, tenant, tableId))) return 'flag_lost' as const;
        const has = (await sql`select 1 from pg_catalog.pg_constraint where conname = ${attach.constraint} and conrelid = to_regclass(${t})`.execute(tx)).rows.length > 0;
        if (!has) await this.ddl.run(tx, [`alter table ${t} add constraint ${quoteIdent(attach.constraint)} unique using index ${quoteIdent(attach.index)}`]);
        return 'attached' as const;
      });
      if (outcome === 'stale') return { status: 'stale', flagged: true };
      if (outcome === 'skipped') return { status: 'ok', flagged: true, replayed: true }; // no attach: nothing to replay
      if (outcome === 'flag_lost') throw new RetryLaterError(0, 'ddl_swap_flag_lost', { countsAsAttempt: false });
      const lsn = await this.commitLsn.lastCommitLsn();
      if (lsn) this.#attachLsn.set(columnId, lsn);
      await this.hooks.afterAttach?.();
    }

    // (4) wait for replicas to replay the attach (a redelivery only waits)
    const lsn = this.#attachLsn.get(columnId) ?? (await this.#lsnBound(ws, ctx.requestId));
    const replayed = await this.#waitReplayed(lsn);
    return { status: 'ok', flagged: true, replayed };
  }

  /**
   * An LSN at or after the attach commit when this process did not record one (redelivery on another worker, or the
   * port returned null, e.g. N's request-scoped `lastCommitLsn()` in a job): the primary's current WAL position read
   * now, after the attach committed. Never "no LSN, so replayed" — that would clear the flag before the replicas caught up.
   */
  async #lsnBound(ws: string, requestId: string): Promise<string> {
    const fromPort = await this.commitLsn.lastCommitLsn();
    if (fromPort) return fromPort;
    return this.db.withWorker(ws, requestId, async (tx) => (await sql<{ lsn: string }>`select pg_current_wal_lsn()::text lsn`.execute(tx)).rows[0].lsn);
  }

  /** The live column's current `type` and `unique` (null: deleted), read in `tx` as `wb_app`. */
  async #columnIn(tx: Transaction<DB>, ws: string, columnId: string): Promise<{ type: string; unique: boolean } | null> {
    return withRole(tx, 'wb_app', async () => {
      const r = (
        await sql<{ type: string; unique: boolean }>`
          select type, "unique" from public.data_columns where workspace_id = ${ws}::uuid and id = ${columnId}::uuid and deleted_at is null`.execute(tx)
      ).rows[0];
      return r ?? null;
    });
  }

  async #waitReplayed(lsn: string): Promise<boolean> {
    const deadline = Date.now() + this.config.replayTimeoutMs;
    for (;;) {
      if (await this.router.replayedPast(lsn)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(this.config.replayPollMs);
    }
  }

  async finish(tx: Transaction<DB>, result: BuildResult | Reconcile, msg: QueueMessage, ctx: JobContext): Promise<{ ok: true } | FinishRetry> {
    // perform was skipped (`stale_in_flight`: the reaper found the attempt stuck; `request_changed`): recorded retry, the next delivery prepares again
    if (isReconcile(result)) return { retryInSeconds: 1 };
    const p = this.#payload(msg);
    const ws = msg.workspaceId;
    const tenant = systemContext(ws, ctx.requestId);

    if (result.status === 'stale') {
      // the newer job (queued by the type change) owns the column; only give back a flag this delivery took
      if (result.flagged) await this.swap.end(tx, tenant, p.tableId);
      this.#attachLsn.delete(p.columnId);
      return { ok: true };
    }

    if (result.status === 'unique_failed') {
      const { meta, column } = await this.catalog.loadByColumn(tx, p.columnId, { workspaceId: ws });
      if (column.type !== p.type) return { ok: true }; // stale: the duplicate is judged by the newer job's statement
      const violators = await uniqueViolators(tx, meta, column, VIOLATOR_LIMIT);
      await withRole(tx, 'wb_app', async () => {
        await sql`
          update public.data_columns set "unique" = false, index_status = 'failed', updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid`.execute(tx);
      });
      await writeDdlAudit(tx, tenant, {
        action: 'column.unique_failed',
        targetType: 'column',
        targetId: p.columnId,
        data: { tableId: p.tableId, violators: violators.slice(0, VIOLATOR_LIMIT) },
      });
      return { ok: true };
    }

    if (result.flagged && !result.replayed) return { retryInSeconds: REPLAY_RETRY_SECONDS }; // flag stays; the next delivery only waits
    if (result.flagged) await this.swap.end(tx, tenant, p.tableId);
    this.#attachLsn.delete(p.columnId);
    // another build_index queued for the same column and type (e.g. setUnique while an earlier build ran) marks it
    // ready itself; a job of an older type is stale and never will, so it does not hold the column back. A type
    // change after perform's last check leaves the column to the newer job (type guard).
    await withRole(tx, 'wb_app', async () => {
      await sql`
        update public.data_columns set index_status = 'ready', updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid and deleted_at is null and type = ${p.type}
          and not exists (
            select 1 from public.jobs j
            where j.workspace_id = ${ws}::uuid and j.kind = ${BUILD_INDEX_KIND} and j.status in ('pending', 'failed')
              and j.payload ->> 'columnId' = ${p.columnId} and j.payload ->> 'type' = ${p.type} and j.id <> ${msg.jobId}::uuid)`.execute(tx);
    });
    return { ok: true };
  }

  /** Dead (retries exhausted, `MAX_JOB_AGE`): never leave the workspace pinned to the primary or the column half-built. */
  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    let p: BuildIndexPayload;
    try {
      p = this.#payload(msg);
    } catch {
      return;
    }
    const ws = msg.workspaceId;
    const tenant = systemContext(ws, ctx.requestId);
    const hadUnique = p.indexes.some((s) => s.unique);
    // only a job with a unique index can have taken the flag (attach); one without must not clear a flag that a
    // concurrent attach/swap of the same table holds
    if (hadUnique) await this.swap.end(ctx.tx, tenant, p.tableId);
    const failed = await withRole(ctx.tx, 'wb_app', async () =>
      (
        await sql`
          update public.data_columns
          set index_status = 'failed', "unique" = case when ${hadUnique} then false else "unique" end, updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid and deleted_at is null and index_status <> 'ready'
            and type = ${p.type}`.execute(ctx.tx) // a stale job (older type) never fails the newer build
      ).numAffectedRows,
    );
    if (failed && failed > 0n) {
      await writeDdlAudit(ctx.tx, tenant, { action: 'column.index_failed', targetType: 'column', targetId: p.columnId, data: { tableId: p.tableId, error: error.slice(0, 500) } });
    }
    this.#attachLsn.delete(p.columnId);
  }
}
