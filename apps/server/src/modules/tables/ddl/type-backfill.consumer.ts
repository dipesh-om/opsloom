import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { COLUMN_TYPES, type ColumnOptions, type ColumnType, isUuid, LIMITS, type QueueMessage, uuidv7 } from '@wb/types';
import { sql, type RawBuilder, type SqlBool, type Transaction } from 'kysely';
import { COMMIT_LSN, type CommitLsnPort } from '../../../common/db/commit-lsn.port';
import { ReplicaRouter } from '../../../db/replica-router';
import { PlatformError } from '../../../common/errors';
import { JOBS_PORT, type JobsPort } from '../../../common/jobs/jobs.port';
import { systemContext, type TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { RetryLaterError } from '../../jobs/retry-later.error';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import { RuleResolver } from '../../rules/rule-resolver';
import { retypeProblems } from '../calc/calc-retype';
import { calcColumnsAfterRetype, enqueueRetypeRecompute } from '../calc/calc-recompute-retype';
import { writeDdlAudit } from '../ddl-audit';
import { TableCatalog, type PhysicalColumnDTO } from '../table-catalog';
import { isEngineType, takesChoices, uniqueModeOf } from './column-types';
import {
  dropShadowColumnSql,
  dropShadowTriggerSql,
  indexSql,
  optionsCheckSql,
  requiredSql,
  SHADOW_MARKER_PREFIX,
  triggersSql,
  uniqueIndexSql,
} from './ddl-builder';
import { DdlExecutor, withRole } from './ddl-executor';
import { bumpSchemaVersion } from './schema-version';
import { toIndexSpecs, type IndexSpec } from './index-builder';
import { constraintName, indexName, quoteIdent, shadowColumnName, shadowIndexName, tableRef, uuidHex } from './physical';
import { WorkspaceSchemas } from '../workspace-schemas';
import { SwapGuard } from './swap-guard';
import { conversion, defaultAfterTypeChange, type Conversion } from './type-change';
import { reportsUsingColumn } from '../report-dependents';

// Task 15b (Rev 7 H5, Rev 7b F3/F11): `changeColumnType` above `LIMITS.typeChangeWarnRows` rows. The request adds the
// shadow column `n_<hex>` + trigger `wb_shadow_<hex>` and enqueues one `change_type_backfill` message; this consumer
// then runs the four phases, each a message of its own so a retry redoes only its phase:
//   backfill  keyset batches of `batchSize` ids under the table's SHARED advisory lock, one short transaction each;
//             the last batch enqueues `index`
//   index     the new type's indexes on `n_<hex>` (temporary names `…_n`) with CREATE INDEX CONCURRENTLY through the
//             session-mode DDL pool (no transaction open), then enqueues `swap`
//   swap      unflagged delivery: `SwapGuard.begin` (staggered -> RetryLaterError, no attempt consumed); granted ->
//             re-enqueue `swap` flagged with a 2 s delay (N's router caches the flag <= 1 s, so replica reads are on the
//             primary before the ACCESS EXCLUSIVE lock). Flagged delivery: ONE `withDdl` transaction that checks, drops
//             the old column, renames `n_` to `c_`, renames the indexes, resyncs the triggers and updates the metadata;
//             then VALIDATE CONSTRAINT through the DDL pool and `release`
//   release   waits for `ReplicaRouter.replayedPast(swapLsn)` (RetryLaterError without an attempt until true), then
//             `SwapGuard.end`
// `onDead` of any phase removes a shadow column that is still this run's and clears the flag it holds.
//
// N's single-phase runner holds the job's transaction open around `handle`, and `CREATE INDEX CONCURRENTLY` waits for
// every older transaction, so this handler is registered as a THREE-phase one with an empty transaction on either side:
// `prepare` validates the payload, `perform` does the whole delivery on transactions of its own (no runner transaction
// open), `finish` only acknowledges. Every phase is idempotent (`idempotent: true`): a redelivery of an in-flight
// attempt performs again and finds the state the earlier attempt left. One message per workspace at a time.

export const CHANGE_TYPE_BACKFILL_KIND = 'change_type_backfill';

export type BackfillPhase = 'backfill' | 'index' | 'swap' | 'release';
const PHASES: readonly BackfillPhase[] = ['backfill', 'index', 'swap', 'release'];

export interface ChangeTypeBackfillPayload {
  tableId: string;
  columnId: string;
  /** The column's type when the run started; a column of another type (changed since) makes the message stale. */
  fromType: ColumnType;
  /** The target type; the SQL is rebuilt from the two types, the payload carries no SQL. */
  toType: ColumnType;
  options: ColumnOptions;
  forceNull: boolean;
  /** Identifies the run: stored on the shadow column's comment, so a message of an older run finds a foreign shadow. */
  runId: string;
  phase: BackfillPhase;
  /** backfill: the keyset cursor (`id > afterId`); null = from the start. */
  afterId: string | null;
  /** swap: the flag is held (the message was re-enqueued by `SwapGuard.begin`). */
  flagged: boolean;
  /** Bumped when a phase is redone (indexes missing at swap, flag lost) so every message has its own idempotency key. */
  round: number;
  /** release: the commit LSN the replicas must replay. */
  swapLsn?: string;
}

/**
 * The row count above which `changeColumnType` takes the shadow-column path. Defaults to `LIMITS.typeChangeWarnRows`
 * (frozen in @wb/types); tests lower it to keep small tables on the shadow path.
 */
@Injectable()
export class TypeChangeConfig {
  warnRows: number = LIMITS.typeChangeWarnRows;
}

export interface TypeBackfillConfig {
  /** Ids covered by one message (keyset page). */
  batchSize: number;
  /**
   * Rows updated per transaction inside a message. Each transaction row-locks its rows until it commits, and a writer
   * that touches one of them waits that long; 500 rows keep the hold to ~0.1 s where one 5,000-row transaction held it
   * for ~0.7 s (measured, docs/operations/perf/ddl-online-1m.md).
   */
  chunkSize: number;
}

/** Test seams (mutable on the instance; production code never sets them). */
export interface TypeBackfillHooks {
  /** After a backfill batch committed, with the number of ids it covered. */
  afterBatch?(rows: number): Promise<void>;
  /** After `SwapGuard.begin` committed (the workspace slot is taken). */
  afterBegin?(tableId: string): Promise<void>;
  /** Before the swap transaction is opened (writers queue on the exclusive advisory lock from here on). */
  beforeSwap?(): Promise<void>;
  /** Inside the swap transaction, after the checks and before the first DDL statement. */
  duringSwap?(): Promise<void>;
  /** After the swap transaction committed. */
  afterSwap?(): Promise<void>;
  /** After `SwapGuard.end` committed (the slot is free). */
  afterEnd?(tableId: string): Promise<void>;
}

const DEFAULT_CONFIG: TypeBackfillConfig = { batchSize: 5_000, chunkSize: 500 };
const STAGGER_RETRY_SECONDS = 5;
const FLAG_SETTLE_SECONDS = 2;
const REPLAY_RETRY_SECONDS = 2;
const LOCK_RETRY_SECONDS = 3;
const SAMPLE_LIMIT = 20;
const LSN_RE = /^[0-9A-F]+\/[0-9A-F]+$/i;

const pgCode = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

/** What a message finds when it looks at the column and its shadow. */
interface Inspection {
  /** The column is live (not soft-deleted) in this table. */
  live: boolean;
  type: string | null;
  /** The run id on the shadow column's comment; null when there is no shadow column or no marker. */
  marker: string | null;
  shadowExists: boolean;
  /** The stored names, and the table's schema version read in the same transaction; null when the column row is gone (its table was purged). */
  names: Names | null;
}

/** The table and column as stored (`data_tables.physical_name`, `data_columns.physical_name`), never recomputed from ids. */
interface Names {
  schema: string;
  table: string;
  column: string;
  /** `"schema"."table"`, quoted. */
  rel: string;
  /** The table's `schema_version` as read with the names (one tableRef guard for statements run as `wb_app`). */
  version: number;
}

type SwapOutcome =
  | { status: 'swapped'; swapMs: number }
  | { status: 'aborted' }
  | { status: 'already' }
  | { status: 'stale' }
  | { status: 'gone' }
  | { status: 'flag_lost' }
  | { status: 'reindex' };

interface Prepared extends PreparedBase {
  msg: QueueMessage;
}

@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [CHANGE_TYPE_BACKFILL_KIND], perWorkspaceConcurrency: 1 })
export class TypeBackfillConsumer implements QueueHandler<Prepared, void> {
  config: TypeBackfillConfig = { ...DEFAULT_CONFIG };
  hooks: TypeBackfillHooks = {};
  /** Swap commit LSNs kept between deliveries of this process; another process waits for the current WAL position. */
  readonly #swapLsn = new Map<string, string>();

  constructor(
    private readonly db: DbService,
    private readonly ddl: DdlExecutor,
    private readonly catalog: TableCatalog,
    private readonly swap: SwapGuard,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    private readonly router: ReplicaRouter,
    @Inject(COMMIT_LSN) private readonly commitLsn: CommitLsnPort,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** The payload, validated: ids are uuids, both types are registered, the phase is known. Nothing in it is SQL. */
  #payload(msg: QueueMessage): ChangeTypeBackfillPayload {
    const p = msg.payload as Partial<ChangeTypeBackfillPayload> | null;
    const bad = (why: string) => new PlatformError('internal', `change_type_backfill: malformed payload (${why})`);
    if (!p || typeof p !== 'object') throw bad('not an object');
    if (!isUuid(p.tableId ?? '') || !isUuid(p.columnId ?? '') || !isUuid(p.runId ?? '')) throw bad('ids');
    if (!COLUMN_TYPES.has(p.fromType as string) || !COLUMN_TYPES.has(p.toType as string)) throw bad('types');
    if (!PHASES.includes(p.phase as BackfillPhase)) throw bad('phase');
    if (p.afterId != null && !isUuid(p.afterId)) throw bad('afterId');
    if (p.swapLsn !== undefined && !LSN_RE.test(p.swapLsn)) throw bad('swapLsn');
    if (p.phase === 'release' && p.swapLsn === undefined) throw bad('release without swapLsn');
    const choices = p.options?.choices;
    if (choices !== undefined && (!Array.isArray(choices) || choices.some((c) => typeof c?.value !== 'string'))) throw bad('options');
    return {
      tableId: (p.tableId as string).toLowerCase(),
      columnId: (p.columnId as string).toLowerCase(),
      fromType: p.fromType as ColumnType,
      toType: p.toType as ColumnType,
      options: (p.options ?? {}) as ColumnOptions,
      forceNull: p.forceNull === true,
      runId: (p.runId as string).toLowerCase(),
      phase: p.phase as BackfillPhase,
      afterId: p.afterId ? p.afterId.toLowerCase() : null,
      flagged: p.flagged === true,
      round: Number.isInteger(p.round) ? (p.round as number) : 0,
      ...(p.swapLsn !== undefined ? { swapLsn: p.swapLsn } : {}),
    };
  }

  /** The conversion of the run, rebuilt from its two types and target choices. */
  #conversion(p: ChangeTypeBackfillPayload): Conversion {
    const conv = conversion(p.fromType, p.toType, { options: p.options.choices?.map((c) => c.value) });
    if (!conv) throw new PlatformError('internal', `change_type_backfill: no conversion from ${p.fromType} to ${p.toType}`);
    return conv;
  }

  async prepare(_tx: Transaction<DB>, msg: QueueMessage): Promise<Prepared> {
    this.#payload(msg); // malformed payloads fail here, before anything runs
    return { requestHash: createHash('sha256').update(JSON.stringify(msg.payload ?? null)).digest('hex'), idempotent: true, msg };
  }

  async perform(prepared: Prepared, ctx: PerformContext): Promise<void> {
    const msg = prepared.msg;
    const p = this.#payload(msg);
    switch (p.phase) {
      case 'backfill':
        return this.#backfill(msg, p, ctx.requestId);
      case 'index':
        return this.#index(msg, p, ctx.requestId);
      case 'swap':
        return p.flagged ? this.#swapFlagged(msg, p, ctx.requestId) : this.#swapBegin(msg, p, ctx.requestId);
      case 'release':
        return this.#release(msg, p, ctx.requestId);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------------------------------------------

  /** Follow-up message of the same run (same transaction as the caller's work: both commit or neither). */
  async #enqueue(tx: Transaction<DB>, msg: QueueMessage, p: ChangeTypeBackfillPayload, next: Partial<ChangeTypeBackfillPayload> & { phase: BackfillPhase }, key: string, delaySeconds?: number): Promise<void> {
    const payload: ChangeTypeBackfillPayload = { ...p, afterId: null, flagged: false, ...next };
    if (payload.phase !== 'release') delete payload.swapLsn;
    await this.jobs.enqueue(
      tx,
      {
        workspaceId: msg.workspaceId,
        kind: CHANGE_TYPE_BACKFILL_KIND,
        jobId: uuidv7(),
        idempotencyKey: `ctb:${p.runId}:${key}`,
        depth: msg.depth,
        rootRunId: msg.rootRunId,
        payload,
      },
      delaySeconds === undefined ? undefined : { delaySeconds },
    );
  }

  /** `{rel, guard}` of the table named by `names`, for a statement run as `wb_app` (the guard goes in its WHERE). */
  #ref(p: ChangeTypeBackfillPayload, n: Names): { rel: RawBuilder<unknown>; guard: RawBuilder<SqlBool> } {
    const { rel, guard } = tableRef({ id: p.tableId, schema: n.schema, physicalName: n.table, schemaVersion: n.version });
    return { rel, guard };
  }

  /** Column, stored names and shadow state in `tx` (read as `wb_app`): the column row is loaded once per call. */
  async #inspect(tx: Transaction<DB>, ws: string, p: ChangeTypeBackfillPayload): Promise<Inspection> {
    const col = await withRole(tx, 'wb_app', async () =>
      (
        await sql<{ type: string; col: string; tbl: string; version: string; deleted: boolean }>`
          select c.type, c.physical_name col, t.physical_name tbl, t.schema_version version, c.deleted_at is not null deleted
          from public.data_columns c
          join public.data_tables t on t.workspace_id = c.workspace_id and t.id = c.table_id
          where c.workspace_id = ${ws}::uuid and c.id = ${p.columnId}::uuid and c.table_id = ${p.tableId}::uuid`.execute(tx)
      ).rows[0],
    );
    let names: Names | null = null;
    if (col) {
      // as wb_app: the workspace key is tenant-walled, and a DDL transaction (the swap, an abort) runs as wb_ddl
      const schema = await withRole(tx, 'wb_app', () => WorkspaceSchemas.of(tx, ws));
      names = { schema, table: col.tbl, column: col.col, rel: `${quoteIdent(schema)}.${quoteIdent(col.tbl)}`, version: Number(col.version) };
    }
    const shadow =
      names === null
        ? undefined
        : (
            await sql<{ c: string | null }>`
              select col_description(a.attrelid, a.attnum) c from pg_catalog.pg_attribute a
              where a.attrelid = to_regclass(${names.rel}) and a.attname = ${shadowColumnName(p.columnId)} and not a.attisdropped`.execute(tx)
          ).rows[0];
    const comment = shadow?.c ?? null;
    return {
      names,
      live: col !== undefined && !col.deleted,
      type: col && !col.deleted ? col.type : null,
      marker: comment?.startsWith(SHADOW_MARKER_PREFIX) ? comment.slice(SHADOW_MARKER_PREFIX.length) : null,
      shadowExists: shadow !== undefined,
    };
  }

  #active = (i: Inspection, p: ChangeTypeBackfillPayload): boolean => i.live && i.type === p.fromType && i.marker === p.runId;
  #swapped = (i: Inspection, p: ChangeTypeBackfillPayload): boolean => i.live && i.type === p.toType && !i.shadowExists;

  /** The temporary index statements for the new type on the shadow column, from the CURRENT column metadata (unique may have changed). */
  #shadowSpecs(n: Names, p: ChangeTypeBackfillPayload, column: PhysicalColumnDTO): IndexSpec[] {
    const table = { id: p.tableId, schema: n.schema, physicalName: n.table };
    const target = { ...column, type: p.toType, options: p.options };
    return toIndexSpecs([
      ...indexSql(table, target, { concurrently: true, shadow: true }),
      ...(column.unique && uniqueModeOf(p.toType) !== null ? uniqueIndexSql(table, target, { concurrently: true, shadow: true }) : []),
    ]);
  }

  /** Names of the given temporary indexes that exist, with their validity. */
  async #existing(tx: Transaction<DB>, schema: string, names: string[]): Promise<Map<string, boolean>> {
    const rows = (
      await sql<{ relname: string; indisvalid: boolean }>`
        select c.relname, i.indisvalid from pg_catalog.pg_index i
        join pg_catalog.pg_class c on c.oid = i.indexrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = ${schema} and c.relname = any(${names}::text[])`.execute(tx)
    ).rows;
    return new Map(rows.map((r) => [r.relname, r.indisvalid] as const));
  }

  /** Every temporary index name a column may carry (used to drop ones no longer wanted). */
  #allShadowIndexNames(columnId: string): string[] {
    return (['b', 'trgm', 'gin', 'ux'] as const).map((k) => shadowIndexName(columnId, k));
  }

  /** An LSN at or after the swap commit when this process did not record one: the primary's WAL position read now. */
  async #lsn(ws: string, requestId: string, runId: string): Promise<string> {
    const kept = this.#swapLsn.get(runId);
    if (kept) return kept;
    const lsn =
      (await this.commitLsn.lastCommitLsn()) ??
      (await this.db.withWorker(ws, requestId, async (tx) => (await sql<{ lsn: string }>`select pg_current_wal_lsn()::text lsn`.execute(tx)).rows[0].lsn));
    this.#swapLsn.set(runId, lsn);
    return lsn;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // phase backfill
  // ---------------------------------------------------------------------------------------------------------------

  async #backfill(msg: QueueMessage, p: ChangeTypeBackfillPayload, requestId: string): Promise<void> {
    const ws = msg.workspaceId;
    const conv = this.#conversion(p);
    const n = quoteIdent(shadowColumnName(p.columnId));
    const size = this.config.batchSize;

    // The page of ids (a read), then its rows in chunks, each chunk its own short transaction under the table's SHARED
    // advisory lock (as RowWriter): it queues behind a swap holding the lock exclusively, and the swap cannot start while
    // a chunk runs. Inspecting under the lock means the shadow column cannot vanish mid-chunk. The last chunk also
    // enqueues the follow-up message, so the cursor only advances once every row of the page is done.
    const page = await this.db.withWorker(ws, requestId, async (tx) => {
      await sql`select pg_advisory_xact_lock_shared(hashtextextended(${p.tableId}::text, 0))`.execute(tx);
      const i = await this.#inspect(tx, ws, p);
      if (!i.live) return { state: 'gone' as const };
      if (!this.#active(i, p)) return { state: 'stale' as const };
      const { rel, guard } = this.#ref(p, i.names as Names);
      const ids = (
        await sql<{ id: string }>`
          select id from ${rel} where ${guard} and ${p.afterId === null ? sql`true` : sql`id > ${p.afterId}::uuid`} order by id limit ${size}`.execute(tx)
      ).rows.map((r) => r.id);
      return { state: 'ok' as const, ids };
    });
    if (page.state === 'gone') return this.#cleanupIfOurs(ws, p, requestId, null);
    if (page.state === 'stale') return;

    const chunk = Math.max(1, this.config.chunkSize);
    const chunks: string[][] = [];
    for (let k = 0; k < page.ids.length; k += chunk) chunks.push(page.ids.slice(k, k + chunk));
    if (chunks.length === 0) chunks.push([]);
    const last = page.ids[page.ids.length - 1];
    let res: { state: 'ok' | 'stale' | 'gone' } = { state: 'ok' };
    for (const [k, ids] of chunks.entries()) {
      res = await this.db.withWorker(ws, requestId, async (tx) => {
        await sql`select pg_advisory_xact_lock_shared(hashtextextended(${p.tableId}::text, 0))`.execute(tx);
        const i = await this.#inspect(tx, ws, p);
        if (!i.live) return { state: 'gone' as const };
        if (!this.#active(i, p)) return { state: 'stale' as const };
        if (ids.length > 0) {
          // n_ only: wb_row_before/after compare the user columns, so this bumps no version and writes no history.
          const names = i.names as Names;
          const { rel, guard } = this.#ref(p, names);
          const c = quoteIdent(names.column);
          await sql`
            update ${rel} set ${sql.raw(n)} = case when ${sql.raw(conv.convertible(c))} then (${sql.raw(conv.using(c))}) end
            where ${guard} and id = any(${ids}::uuid[]) and ${sql.raw(c)} is not null`.execute(tx);
        }
        if (k === chunks.length - 1) {
          if (page.ids.length === size) await this.#enqueue(tx, msg, p, { phase: 'backfill', afterId: last }, `backfill:${last}`);
          else await this.#enqueue(tx, msg, p, { phase: 'index', round: p.round }, `index:${p.round}`);
        }
        return { state: 'ok' as const };
      });
      if (res.state !== 'ok') break;
    }
    if (res.state === 'gone') return this.#cleanupIfOurs(msg.workspaceId, p, requestId, null);
    if (res.state === 'stale') return;
    await this.hooks.afterBatch?.(page.ids.length);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // phase index
  // ---------------------------------------------------------------------------------------------------------------

  async #index(msg: QueueMessage, p: ChangeTypeBackfillPayload, requestId: string): Promise<void> {
    const ws = msg.workspaceId;
    const plan = await this.db.withWorker(ws, requestId, async (tx) => {
      const i = await this.#inspect(tx, ws, p);
      if (!i.live) return { state: 'gone' as const };
      if (!this.#active(i, p)) return { state: 'stale' as const };
      const { column } = await this.catalog.loadByColumn(tx, p.columnId, { workspaceId: ws });
      const specs = this.#shadowSpecs(i.names as Names, p, column);
      return { state: 'ok' as const, schema: (i.names as Names).schema, specs, existing: await this.#existing(tx, (i.names as Names).schema, specs.map((s) => s.name)) };
    });
    if (plan.state === 'gone') return this.#cleanupIfOurs(ws, p, requestId, null);
    if (plan.state === 'stale') return;

    const { schema: schemaName } = plan;
    const schema = quoteIdent(schemaName);
    const dropIndex = (name: string) => this.ddl.autocommit(`drop index concurrently if exists ${schema}.${quoteIdent(name)}`, requestId);
    for (const spec of plan.specs) {
      const valid = plan.existing.get(spec.name);
      if (valid === true) continue;
      if (valid === false) await dropIndex(spec.name); // an INVALID leftover of an interrupted build
      try {
        await this.ddl.autocommit(spec.sql, requestId);
      } catch (err) {
        if (spec.unique && pgCode(err) === '23505') {
          await dropIndex(spec.name).catch(() => undefined);
          await this.#abort(ws, p, requestId, 'unique_violation', []); // the converted values collide
          return;
        }
        throw err;
      }
    }

    await this.db.withWorker(ws, requestId, async (tx) => {
      const i = await this.#inspect(tx, ws, p);
      if (!this.#active(i, p)) return; // aborted / superseded while the indexes were built
      await this.#enqueue(tx, msg, p, { phase: 'swap', round: p.round, flagged: false }, `swap:${p.round}:u`);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // phase swap
  // ---------------------------------------------------------------------------------------------------------------

  /** Unflagged delivery: take the workspace's swap slot, then come back flagged after the router had time to see it. */
  async #swapBegin(msg: QueueMessage, p: ChangeTypeBackfillPayload, requestId: string): Promise<void> {
    const ws = msg.workspaceId;
    const tenant = systemContext(ws, requestId);
    const state = await this.db.withWorker(ws, requestId, async (tx) => {
      const i = await this.#inspect(tx, ws, p);
      if (!i.live) return 'gone' as const;
      if (this.#swapped(i, p)) return 'swapped' as const;
      if (!this.#active(i, p)) return 'stale' as const;
      const { column } = await this.catalog.loadByColumn(tx, p.columnId, { workspaceId: ws });
      const specs = this.#shadowSpecs(i.names as Names, p, column);
      const existing = await this.#existing(tx, (i.names as Names).schema, specs.map((s) => s.name));
      if (specs.some((s) => existing.get(s.name) !== true)) {
        // an index is missing (unique switched on since the index phase): build it before taking the slot
        await this.#enqueue(tx, msg, p, { phase: 'index', round: p.round + 1 }, `index:${p.round + 1}`);
        return 'reindex' as const;
      }
      return 'ok' as const;
    });
    if (state === 'gone') return this.#cleanupIfOurs(ws, p, requestId, null);
    if (state === 'stale' || state === 'reindex') return;
    if (state === 'swapped') return this.#postSwap(msg, p, requestId);

    const granted = await this.db.withWorker(ws, requestId, async (tx) => {
      const ok = await this.swap.begin(tx, tenant, p.tableId);
      // in the same transaction as the flag: the flagged message exists exactly when the flag was taken
      if (ok) await this.#enqueue(tx, msg, p, { phase: 'swap', flagged: true }, `swap:${p.round}:f`, FLAG_SETTLE_SECONDS);
      return ok;
    });
    if (!granted) throw new RetryLaterError(STAGGER_RETRY_SECONDS, 'ddl_swap_staggered', { countsAsAttempt: false });
    await this.hooks.afterBegin?.(p.tableId);
  }

  async #swapFlagged(msg: QueueMessage, p: ChangeTypeBackfillPayload, requestId: string): Promise<void> {
    const ws = msg.workspaceId;
    const tenant = systemContext(ws, requestId);
    let out: SwapOutcome;
    await this.hooks.beforeSwap?.();
    try {
      out = await this.db.withDdl(tenant, p.tableId, (tx) => this.#swapTx(tx, msg, p, tenant));
    } catch (err) {
      // lock_timeout (3 s) while waiting for ACCESS EXCLUSIVE: the swap did not happen; try again shortly
      if (pgCode(err) === '55P03') throw new RetryLaterError(LOCK_RETRY_SECONDS, 'ddl_lock_timeout', { countsAsAttempt: false });
      throw err;
    }
    switch (out.status) {
      case 'stale':
      case 'gone':
        // nothing was changed; give the slot back (best effort: a stale run may not own it)
        await this.db.withWorker(ws, requestId, (tx) => this.swap.end(tx, tenant, p.tableId));
        await this.hooks.afterEnd?.(p.tableId);
        return;
      case 'flag_lost':
        await this.db.withWorker(ws, requestId, (tx) => this.#enqueue(tx, msg, p, { phase: 'swap', round: p.round + 1, flagged: false }, `swap:${p.round + 1}:u`));
        return;
      case 'reindex':
        await this.db.withWorker(ws, requestId, (tx) => this.#enqueue(tx, msg, p, { phase: 'index', round: p.round + 1 }, `index:${p.round + 1}`));
        return;
      case 'aborted':
      case 'swapped':
      case 'already':
        await this.#postSwap(msg, p, requestId);
    }
  }

  /**
   * The one `withDdl` transaction of the swap (runs under the table's exclusive advisory lock, lock_timeout 3 s). All
   * checks come first, then the statements; nothing is written until the checks passed.
   */
  async #swapTx(tx: Transaction<DB>, msg: QueueMessage, p: ChangeTypeBackfillPayload, tenant: TenantContext): Promise<SwapOutcome> {
    const t0 = Date.now();
    const ws = msg.workspaceId;
    const n = quoteIdent(shadowColumnName(p.columnId));

    // Reloaded under the exclusive lock (a delete takes the same lock): a column deleted since the last phase is `gone`,
    // nothing is committed and a shadow of this run is dropped. `live` is false once `deleted_at` is set.
    const i = await this.#inspect(tx, ws, p);
    if (!i.live) {
      await this.#dropShadowIn(tx, ws, p);
      return { status: 'gone' };
    }
    if (this.#swapped(i, p)) return { status: 'already' };
    if (!this.#active(i, p)) return { status: 'stale' };
    // another job of this table may have cleared the flag since `begin` (it is per table): take it again first
    if (!(await this.swap.holds(tx, tenant, p.tableId))) return { status: 'flag_lost' };

    const { column } = await this.catalog.loadByColumn(tx, p.columnId, { workspaceId: ws });
    const names = i.names as Names; // live, so the column row exists
    const specs = this.#shadowSpecs(names, p, column);
    const table = { id: p.tableId, schema: names.schema, physicalName: names.table };
    const rel = names.rel;
    const c = quoteIdent(names.column);
    const existing = await this.#existing(tx, names.schema, specs.map((s) => s.name));
    if (specs.some((s) => existing.get(s.name) !== true)) {
      await this.swap.end(tx, tenant, p.tableId);
      return { status: 'reindex' };
    }

    // writers are blocked by the exclusive advisory lock: this is the final word on what did not convert
    const failures = await withRole(tx, 'wb_app', async () => {
      const { rel: from, guard } = this.#ref(p, names);
      return (
        await sql<{ id: string; v: unknown }>`
          select id, ${sql.raw(c)} v from ${from} where ${guard} and ${sql.raw(c)} is not null and ${sql.raw(n)} is null order by id limit ${SAMPLE_LIMIT}`.execute(tx)
      ).rows.map((r) => ({ rowId: r.id, value: r.v }));
    });
    if (failures.length > 0 && (!p.forceNull || column.required)) {
      await this.#abortIn(tx, tenant, p, column, column.required && p.forceNull ? 'constraint_violators' : 'conversion_failed', failures);
      return { status: 'aborted' };
    }

    // the exclusive lock is held: a calc or check added since the start (or a rule version published) may not fit the new type
    const breaks = await withRole(tx, 'wb_app', async () =>
      retypeProblems(tx, await this.catalog.load(tx, p.tableId, { workspaceId: ws }), column, p.toType, this.moduleRef.get(RuleResolver, { strict: false })),
    );
    if (breaks.calc.length + breaks.check.length > 0) {
      await this.#abortIn(tx, tenant, p, column, 'invalid_calc', [...breaks.calc, ...breaks.check].map((x) => ({ error: x.message })));
      return { status: 'aborted' };
    }

    // (Task 28) a report built on the column after the retype started: the `drop column` below would hit 2BP01 and the run
    // would retry forever. Permanent: the run is aborted here, the old column and its data stay as they are.
    const using = await withRole(tx, 'wb_app', () => reportsUsingColumn(tx, ws, { id: p.columnId, physicalName: names.column }, { schema: names.schema, rel }, 10));
    if (using.length > 0) {
      await this.#abortIn(tx, tenant, p, column, 'in_use_by_report', using.map((r) => ({ report: r.key })));
      return { status: 'aborted' };
    }

    await this.hooks.duringSwap?.();

    const dflt = defaultAfterTypeChange(column, p.toType, p.options);
    await withRole(tx, 'wb_app', async () => {
      await sql`
        update public.data_columns
        set type = ${p.toType}, options = ${JSON.stringify(p.options)}::jsonb,
            default_value = ${dflt.value === null ? null : JSON.stringify(dflt.value)}::jsonb, index_status = 'ready', updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid`.execute(tx);
    });
    const meta2 = await this.catalog.load(tx, p.tableId, { workspaceId: ws });
    const updated = [...meta2.columnsByKey.values()].find((x) => x.id === p.columnId) as PhysicalColumnDTO | undefined;
    if (!updated) throw new PlatformError('internal', `column ${p.columnId} missing after type change`);

    const { schema: schemaName } = names;
    const schema = quoteIdent(schemaName);
    const wanted = new Set(specs.map((s) => s.name));
    const stmts: string[] = [
      ...dropShadowTriggerSql(table, column),
      // an unwanted leftover temp index (unique switched off since) goes with the old column's indexes
      ...this.#allShadowIndexNames(p.columnId).filter((x) => !wanted.has(x)).map((x) => `drop index if exists ${schema}.${quoteIdent(x)}`),
      `alter table ${rel} drop column ${c}`, // takes the old type's indexes, checks and unique constraint with it
      `alter table ${rel} rename column ${n} to ${c}`,
      ...specs.map((s) => `alter index ${schema}.${quoteIdent(s.name)} rename to ${quoteIdent(s.name.slice(0, -2))}`),
      ...(updated.unique && uniqueModeOf(updated.type) === 'exact'
        ? [`alter table ${rel} add constraint ${quoteIdent(constraintName(p.columnId, 'uq'))} unique using index ${quoteIdent(indexName(uuidHex(p.columnId), 'ux'))}`]
        : []),
      ...(takesChoices(updated.type) && !isEngineType(updated.type) ? optionsCheckSql(table, updated, { notValid: true }) : []),
      ...(updated.required ? requiredSql(table, updated) : []),
      ...triggersSql(meta2),
    ];
    await this.ddl.run(tx, stmts);
    await bumpSchemaVersion(tx, p.tableId);
    const swapMs = Date.now() - t0;
    // (Task 50) the swap committed the new type: the calculated columns that read the column (or are it) are recomputed
    const stale = await withRole(tx, 'wb_app', () => calcColumnsAfterRetype(tx, meta2, updated.key, this.moduleRef.get(RuleResolver, { strict: false })));
    await enqueueRetypeRecompute(tx, this.jobs, ws, p.tableId, stale, p.runId);

    await writeDdlAudit(tx, tenant, {
      action: 'column.change_type',
      targetType: 'column',
      targetId: p.columnId,
      data: {
        tableId: p.tableId,
        from: p.fromType,
        to: p.toType,
        forceNull: p.forceNull,
        backfilled: true,
        swapMs,
        ...(dflt.cleared ? { defaultValueCleared: true } : {}),
      },
    });
    return { status: 'swapped', swapMs };
  }

  /**
   * After the swap (or the abort) committed: validate the `not valid` options check outside any transaction, then hand
   * the replica wait to `release` with the commit LSN.
   */
  async #postSwap(msg: QueueMessage, p: ChangeTypeBackfillPayload, requestId: string): Promise<void> {
    const ws = msg.workspaceId;
    const lsn = await this.#lsn(ws, requestId, p.runId);
    // validating a validated constraint is a no-op, so a redelivery repeats this safely
    const { rel, unvalidated } = await this.db.withWorker(ws, requestId, async (tx) => {
      const names = (await this.#inspect(tx, ws, p)).names;
      if (names === null) return { rel: '', unvalidated: [] as string[] };
      return {
        rel: names.rel,
        unvalidated: (
          await sql<{ conname: string }>`
            select conname from pg_catalog.pg_constraint
            where conrelid = to_regclass(${names.rel}) and conname = ${constraintName(p.columnId, 'opts')} and not convalidated`.execute(tx)
        ).rows.map((r) => r.conname),
      };
    });
    for (const name of unvalidated) {
      await this.ddl.autocommit(`alter table ${rel} validate constraint ${quoteIdent(name)}`, requestId);
    }
    await this.hooks.afterSwap?.();
    await this.db.withWorker(ws, requestId, (tx) => this.#enqueue(tx, msg, p, { phase: 'release', swapLsn: lsn }, 'release'));
  }

  // ---------------------------------------------------------------------------------------------------------------
  // phase release
  // ---------------------------------------------------------------------------------------------------------------

  async #release(msg: QueueMessage, p: ChangeTypeBackfillPayload, requestId: string): Promise<void> {
    const ws = msg.workspaceId;
    if (!(await this.router.replayedPast(p.swapLsn as string))) {
      throw new RetryLaterError(REPLAY_RETRY_SECONDS, 'replica_replay', { countsAsAttempt: false });
    }
    await this.db.withWorker(ws, requestId, (tx) => this.swap.end(tx, systemContext(ws, requestId), p.tableId));
    this.#swapLsn.delete(p.runId);
    await this.hooks.afterEnd?.(p.tableId);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // abort and cleanup
  // ---------------------------------------------------------------------------------------------------------------

  /** Drops this run's trigger, function and shadow column in `tx` (as `wb_ddl`); only when the marker is this run's. */
  async #dropShadowIn(tx: Transaction<DB>, ws: string, p: ChangeTypeBackfillPayload): Promise<boolean> {
    const i = await this.#inspect(tx, ws, p);
    if (i.marker !== p.runId || i.names === null) return false;
    const table = { id: p.tableId, schema: i.names.schema, physicalName: i.names.table };
    await this.ddl.run(tx, [...dropShadowTriggerSql(table, { id: p.columnId }), ...dropShadowColumnSql(table, { id: p.columnId })]);
    return true;
  }

  /**
   * Abandons the run inside a DDL transaction: shadow column, trigger and function go (with the temporary indexes),
   * `index_status` returns to `ready` for the old type, and `column.change_type_failed` is audited.
   */
  async #abortIn(tx: Transaction<DB>, tenant: TenantContext, p: ChangeTypeBackfillPayload, column: PhysicalColumnDTO, reason: string, failures: unknown[]): Promise<void> {
    await this.#dropShadowIn(tx, tenant.workspaceId, p);
    await bumpSchemaVersion(tx, p.tableId);
    await withRole(tx, 'wb_app', async () => {
      await sql`
        update public.data_columns set index_status = 'ready', updated_at = now()
        where workspace_id = ${tenant.workspaceId}::uuid and id = ${p.columnId}::uuid and type = ${p.fromType}`.execute(tx);
    });
    await writeDdlAudit(tx, tenant, {
      action: 'column.change_type_failed',
      targetType: 'column',
      targetId: p.columnId,
      data: { tableId: p.tableId, from: column.type, to: p.toType, reason, failures: failures.slice(0, SAMPLE_LIMIT) },
    });
  }

  /** Abort from a phase that holds no flag (the index phase): its own DDL transaction. */
  async #abort(ws: string, p: ChangeTypeBackfillPayload, requestId: string, reason: string, failures: unknown[]): Promise<void> {
    const tenant = systemContext(ws, requestId);
    await this.db.withDdl(tenant, p.tableId, async (tx) => {
      const i = await this.#inspect(tx, ws, p);
      if (i.marker !== p.runId) return;
      const { column } = await this.catalog.loadByColumn(tx, p.columnId, { workspaceId: ws });
      await this.#abortIn(tx, tenant, p, column, reason, failures);
    });
  }

  /** Removes this run's leftovers when the column is gone (deleted mid-run); `error` set means a dead run (audit + status). */
  async #cleanupIfOurs(ws: string, p: ChangeTypeBackfillPayload, requestId: string, error: string | null): Promise<void> {
    const tenant = systemContext(ws, requestId);
    await this.db.withDdl(tenant, p.tableId, async (tx) => {
      const i = await this.#inspect(tx, ws, p);
      if (i.names === null) return; // the table is gone
      if (i.marker !== p.runId) return;
      if (error !== null && i.live && !this.#swapped(i, p)) {
        const { column } = await this.catalog.loadByColumn(tx, p.columnId, { workspaceId: ws });
        await this.#abortIn(tx, tenant, p, column, 'job_dead', [{ error: error.slice(0, 500) }]);
      } else {
        await this.#dropShadowIn(tx, ws, p);
      }
    });
  }

  /** Dead (retries exhausted, `MAX_JOB_AGE`): no shadow column left behind, and the flag this run holds is cleared. */
  async finish(_tx: Transaction<DB>, result: void | Reconcile): Promise<{ ok: true } | { retryInSeconds: number }> {
    // perform was skipped (`stale_in_flight` / `request_changed`): recorded retry; the next delivery prepares again
    if (isReconcile(result)) return { retryInSeconds: 1 };
    return { ok: true };
  }

  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    let p: ChangeTypeBackfillPayload;
    try {
      p = this.#payload(msg);
    } catch {
      return;
    }
    const ws = msg.workspaceId;
    if (p.phase !== 'release') await this.#cleanupIfOurs(ws, p, ctx.requestId, error);
    // only a flagged swap message or the release holds the flag (`begin` and the flagged message commit together)
    if (p.flagged || p.phase === 'release') await this.swap.end(ctx.tx, systemContext(ws, ctx.requestId), p.tableId);
    this.#swapLsn.delete(p.runId);
  }
}
