import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { isUuid, type QueueMessage, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { JOBS_PORT, type JobsPort } from '../../../common/jobs/jobs.port';
import { SYSTEM_ACTOR, systemContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { pagedChunks } from '../../jobs/paged-chunks';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import { RowWriter } from '../../rows/row-writer';
import { CalcJobFailure, deadReason, failureCode } from '../calc/calc-failure';
import { frozenRowIds, markLockedStale } from '../calc/calc-locks';
import { lockedRowsNote } from '../calc/calc-recompute-payload';
import { writeDdlAudit } from '../ddl-audit';
import { TableCatalog } from '../table-catalog';
import { withRole } from './ddl-executor';
import { tableRef } from './physical';

// Track R Task 49 (spec 2026-09-30-rules-engine-design.md §7.3, Open points 21 and 22): fills a new or changed calculated
// column of a table that has rows. `calc_status` is `computing` from the save until the last page is done, then `ready`; a
// message that dies sets it to `failed` (audit `column.calc_failed` with the reason).
//
//   The run: every save of a calc starts one (`data_columns.calc_run`, a new uuid; `calc_cursor` = the last row id it finished).
//   A message belongs to the column only while `calc_run` is its run id, the column is `computing` and the table is live, so a
//   calc saved A -> B -> A cannot be finished by the first A, a deleted column or an archived table ends the run quietly (the job
//   is done, nothing is marked failed), and a second save of the same spec while computing joins the running chain.
//
//   A message is one page: the next `pageSize` ids after `afterId` (keyset, `id > afterId`, archived rows left out). Its rows are
//   written in chunks of `chunkSize` (50-100: short row locks), each its own transaction under the table's SHARED advisory lock
//   (the one RowWriter takes), so a DDL on the table queues behind a chunk and never runs inside one. Each chunk advances
//   `calc_cursor` in its own transaction, so a message that dies resumes after its last finished chunk and a retry never redoes
//   them. A message stops STARTING chunks once `budgetMs` of its own time is used (checked before each chunk; the runner takes the
//   message back at its deadline) and enqueues the rest from the last finished id.
//
//   Rows go through `RowWriter.write(..., 'recompute', {calc: 'all', events: 'page', skipHistory: <the column>, updateOnly})`: the
//   same calc step, access and checks as every write. History is skipped only for the target column going from null to a value
//   (the first fill); a formula change, a column that held data, or a sibling calculated column that moves is recorded, naming
//   the rule version where there is one. Recompute events fire no automation and publish no page. A failure of the machinery
//   (the runner is down, `not_ready`) throws: the chunk rolls back, the message is retried by the runner with backoff and, once it
//   runs out of attempts, `onDead` marks the column `failed`. Nothing is ever written as an empty cell for it. Only a rule's own
//   errors become issues (inside the calc step). A malformed payload is logged and dropped: it sets no state.
//
//   One message per workspace at a time (`perWorkspaceConcurrency: 1`).

const CALC_BACKFILL_KIND = 'calc_backfill';

export interface CalcBackfillPayload {
  tableId: string;
  columnId: string;
  /** Identifies the run (one per save of the calc), so a second save of the same column is never taken for a repeat. */
  runId: string;
  /** `md5(calc::text)` of the calc this run fills; a column with another calc makes the message stale. */
  calcHash: string;
  /** The keyset cursor (`id > afterId`); null = from the start. */
  afterId: string | null;
  /**
   * True only when the column had no calc before the save that started the run (set server-side in `TablesService#saveCalc`):
   * then an empty cell is a true first fill and a state-frozen row may get it. A changed calc never fills a frozen row.
   */
  firstFill: boolean;
}

export interface CalcBackfillConfig {
  /** Ids covered by one message (keyset page). */
  pageSize: number;
  /** Rows written per transaction inside a message (each holds its row locks until it commits). */
  chunkSize: number;
  /** No new chunk is started once a message has used this long (the runner's deadline is the visibility timeout minus 5 s). */
  budgetMs?: number;
}

/** Test seams (mutable on the instance; production code never sets them). */
export interface CalcBackfillHooks {
  /** Before a chunk's transaction is opened, with the page's ids it covers. */
  beforeChunk?(ids: string[]): Promise<void>;
  /** After a chunk committed. */
  afterChunk?(ids: string[]): Promise<void>;
  /** The clock the time budget reads (ms). */
  now?(): number;
}

const DEFAULT_BUDGET_MS = 25_000;
const DEFAULT_CONFIG: CalcBackfillConfig = { pageSize: 5_000, chunkSize: 100, budgetMs: DEFAULT_BUDGET_MS };

interface Prepared extends PreparedBase {
  msg: QueueMessage;
}

/** The producer `TablesService` calls in the saving transaction (so the job exists only if the save commits). */
@Injectable()
export class CalcBackfillProducer {
  constructor(@Inject(JOBS_PORT) private readonly jobs: JobsPort) {}

  async enqueue(tx: Transaction<DB>, job: { workspaceId: string; tableId: string; columnId: string; firstFill?: boolean }): Promise<void> {
    const runId = uuidv7();
    // the run that owns the column from now on: any earlier run (another save of the calc) is stale
    const row = await withRole(tx, 'wb_app', async () =>
      (
        await sql<{ h: string | null }>`
          update public.data_columns set calc_run = ${runId}::uuid, calc_cursor = null
          where workspace_id = ${job.workspaceId}::uuid and id = ${job.columnId}::uuid and table_id = ${job.tableId}::uuid
            and deleted_at is null and calc is not null
          returning md5(calc::text) h`.execute(tx)
      ).rows[0],
    );
    // fail closed: a column that is not calculated here has nothing to fill, and a silently dropped job would leave it computing
    if (!row?.h) throw new PlatformError('internal', 'calc_backfill: the column has no calc to fill');
    const payload: CalcBackfillPayload = { tableId: job.tableId, columnId: job.columnId, runId, calcHash: row.h, afterId: null, firstFill: job.firstFill === true };
    await this.jobs.enqueue(tx, {
      workspaceId: job.workspaceId,
      kind: CALC_BACKFILL_KIND,
      jobId: uuidv7(),
      idempotencyKey: pageKey(job.columnId, runId, null),
      depth: 0,
      rootRunId: null,
      payload,
    });
  }
}

const pageKey = (columnId: string, runId: string, afterId: string | null): string => `calc_backfill:${columnId}:${runId}:${afterId ?? 'start'}`;

@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [CALC_BACKFILL_KIND], perWorkspaceConcurrency: 1 })
export class CalcBackfillConsumer implements QueueHandler<Prepared, void> {
  config: CalcBackfillConfig = { ...DEFAULT_CONFIG };
  hooks: CalcBackfillHooks = {};
  readonly #logger = new Logger(CalcBackfillConsumer.name);

  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    private readonly moduleRef: ModuleRef,
  ) {}

  // RowsModule imports TablesModule: resolved late
  #writer = (): RowWriter => this.moduleRef.get(RowWriter, { strict: false });

  /** The payload, validated: ids are uuids, the hash is an md5. Nothing in it is SQL. Null when it is not (nothing to run). */
  #payload(msg: QueueMessage): CalcBackfillPayload | null {
    const p = msg.payload as Partial<CalcBackfillPayload> | null;
    const bad = (why: string): null => {
      this.#logger.warn(`calc_backfill ${msg.idempotencyKey}: malformed payload (${why}), dropped`);
      return null;
    };
    if (!p || typeof p !== 'object') return bad('not an object');
    if (!isUuid(p.tableId ?? '') || !isUuid(p.columnId ?? '') || !isUuid(p.runId ?? '')) return bad('ids');
    if (typeof p.calcHash !== 'string' || !/^[0-9a-f]{32}$/.test(p.calcHash)) return bad('calcHash');
    if (p.afterId != null && !isUuid(p.afterId)) return bad('afterId');
    return {
      tableId: (p.tableId as string).toLowerCase(),
      columnId: (p.columnId as string).toLowerCase(),
      runId: (p.runId as string).toLowerCase(),
      calcHash: p.calcHash,
      afterId: p.afterId ? p.afterId.toLowerCase() : null,
      firstFill: p.firstFill === true,
    };
  }

  async prepare(_tx: Transaction<DB>, msg: QueueMessage): Promise<Prepared> {
    return { requestHash: createHash('sha256').update(JSON.stringify(msg.payload ?? null)).digest('hex'), idempotent: true, msg };
  }

  /**
   * Is this run still the one that owns the column: live, calculated, `computing`, its run id the column's, the calc the one it
   * started for, on a live table? Read in `tx`. The durable cursor of the run when it is (null = nothing finished yet).
   */
  async #current(tx: Transaction<DB>, ws: string, p: CalcBackfillPayload): Promise<{ cursor: string | null } | null> {
    const col = (
      await sql<{ cursor: string | null }>`
        select c.calc_cursor::text as cursor from public.data_columns c
        join public.data_tables t on t.workspace_id = c.workspace_id and t.id = c.table_id
        where c.workspace_id = ${ws}::uuid and c.id = ${p.columnId}::uuid and c.table_id = ${p.tableId}::uuid
          and c.deleted_at is null and c.calc is not null and md5(c.calc::text) = ${p.calcHash}
          and c.calc_run = ${p.runId}::uuid and c.calc_status = 'computing' and t.archived_at is null`.execute(tx)
    ).rows[0];
    return col ? { cursor: col.cursor } : null;
  }

  async perform(prepared: Prepared, ctx: PerformContext): Promise<void> {
    try {
      await this.#perform(prepared, ctx);
    } catch (err) {
      // the ledger, the audit entry and the server log get the class of the failure, never its text (a database error can embed a cell value)
      const code = failureCode(err);
      this.#logger.warn(`calc_backfill ${prepared.msg.idempotencyKey}: failed (${code})`);
      throw new CalcJobFailure('calc_backfill', code);
    }
  }

  async #perform(prepared: Prepared, ctx: PerformContext): Promise<void> {
    const msg = prepared.msg;
    const p = this.#payload(msg);
    if (p === null) return;
    const ws = msg.workspaceId;
    const pageSize = Math.max(1, this.config.pageSize);
    const chunkSize = Math.max(1, this.config.chunkSize);
    const budget = this.config.budgetMs ?? DEFAULT_BUDGET_MS;
    const now = this.hooks.now ?? Date.now;
    const started = now();

    // The page of ids (live rows only), read under the shared lock together with the check that the run is still current.
    const read = await this.db.withWorker(ws, ctx.requestId, async (tx) => {
      await sql`select pg_advisory_xact_lock_shared(hashtextextended(${p.tableId}::text, 0))`.execute(tx);
      const cur = await this.#current(tx, ws, p);
      if (cur === null) return null;
      const { rel, guard } = tableRef(await this.catalog.load(tx, p.tableId, { workspaceId: ws }));
      const ids = (
        await sql<{ id: string }>`
          select id from ${rel}
          where ${guard} and archived_at is null and ${p.afterId === null ? sql`true` : sql`id > ${p.afterId}::uuid`}
          order by id limit ${pageSize}`.execute(tx)
      ).rows.map((r) => r.id);
      return { ids, cursor: cur.cursor };
    });
    if (read === null) return;
    const page = read.ids;
    // the chunks a dead message already finished (the durable cursor) are not redone
    const todo = read.cursor === null ? page : page.filter((id) => id > (read.cursor as string));

    const chunks: string[][] = [];
    for (let k = 0; k < todo.length; k += chunkSize) chunks.push(todo.slice(k, k + chunkSize));
    if (chunks.length === 0) chunks.push([]);

    // rows of this message left alone because their state locks a calculated column (see #writeChunk); audited when the message ends
    const locked: string[] = [];
    // (`locked` only ever holds ids of chunks that COMMITTED: a chunk adds its own to `extra` for the audit written in its transaction)
    const auditLocked = async (tx: Transaction<DB>, columnKey: string, extra: readonly string[] = []): Promise<void> => {
      const all = [...locked, ...extra];
      if (all.length === 0) return;
      this.#logger.warn(`calc_backfill ${p.tableId}.${columnKey}: ${all.length} row(s) left alone, locked by their state`);
      await writeDdlAudit(tx, systemContext(ws, ctx.requestId), {
        action: 'rows.calc_backfill_skipped',
        targetType: 'table',
        targetId: p.tableId,
        data: lockedRowsNote({ tableId: p.tableId, columnKey, ruleKey: null, versionNo: null }, all),
      });
    };
    const keyOf = async (tx: Transaction<DB>): Promise<string> =>
      (await sql<{ key: string }>`select key from public.data_columns where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid`.execute(tx)).rows[0]?.key ?? '';
    const auditStale = async (): Promise<void> => {
      if (locked.length > 0) await this.db.withWorker(ws, ctx.requestId, async (tx) => auditLocked(tx, await keyOf(tx)));
    };

    await pagedChunks({
      tableId: p.tableId,
      chunks,
      run: (fn) => this.db.withWorker(ws, ctx.requestId, fn),
      isCurrent: async (tx) => (await this.#current(tx, ws, p)) !== null,
      writeChunk: async (tx, ids) => {
        const frozen = await this.#writeChunk(tx, ws, p, ids);
        if (ids.length > 0) await this.#advanceCursor(tx, ws, p, ids[ids.length - 1]!);
        return frozen;
      },
      onLastChunk: async (tx, frozen) => {
        await auditLocked(tx, await keyOf(tx), frozen);
        if (page.length === pageSize) await this.#enqueueNext(tx, ws, p, page[page.length - 1]!, msg);
        else await this.#markReady(tx, ws, p);
      },
      handOff: async (tx, last) => {
        await auditLocked(tx, await keyOf(tx));
        await this.#enqueueNext(tx, ws, p, last, msg);
      },
      auditStale,
      locked,
      now,
      startedAt: started,
      budgetMs: budget,
      signal: ctx.signal,
      hooks: this.hooks,
    });
  }

  /**
   * One chunk's rows in `tx`: each is locked first (in id order), so a row deleted or archived since the page was read is skipped.
   * Returns the ids of the rows left alone because their state locks a calculated column.
   *
   * State locks (Task 50 review, H2a): the backfill also runs when the calc of an existing column is edited, and then it would
   * overwrite approved values. A row frozen by its state (a lock on a calculated column or on a column one reads) is therefore
   * written only when NOTHING existing could be overwritten, and then only in the target column: a frozen row whose cell of the
   * column being filled is empty AND the run is the first fill of a newly calculated column (`firstFill`; a changed calc never fills a frozen row,
   * even an empty cell: that value would come from a new formula; the freshly computing column, whatever its other calculated columns hold) gets
   * that one cell computed (`calcOnly`; the cell goes null to a value, which writes no history), and no other calculated cell moves.
   * Any other frozen row is left exactly as it is, marked with a `locked_stale` issue, and listed in the
   * audit entry `rows.calc_backfill_skipped`. The column still becomes `ready`: its locked rows keep the old formula's value until
   * the lock lifts and a recompute (or a write of an input) reaches them.
   */
  async #writeChunk(tx: Transaction<DB>, ws: string, p: CalcBackfillPayload, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const meta = await this.catalog.load(tx, p.tableId, { workspaceId: ws });
    const { rel, guard } = tableRef(meta);
    const recs = (await sql<Record<string, unknown> & { id: string }>`select * from ${rel} where ${guard} and id = any(${ids}::uuid[]) and archived_at is null order by id for update`.execute(tx)).rows;
    if (recs.length === 0) return [];
    const target = [...meta.columnsByKey.values()].find((c) => c.id === p.columnId);
    const frozenIds = await frozenRowIds(tx, ws, meta, recs); // one query for the chunk
    const writer = this.#writer();
    const frozen: string[] = [];
    for (const rec of recs) {
      const isFrozen = frozenIds.has(rec.id);
      // a frozen row is written only to fill an empty cell of the target column, and then nothing else of it moves
      // (M1) and only for a first fill: a CHANGED calc must not put a new formula's value on an approved row, empty cell or not
      if (isFrozen && (!target || !p.firstFill || (rec[target.physicalName] !== null && rec[target.physicalName] !== undefined))) {
        frozen.push(rec.id);
        continue;
      }
      // `values` is empty: a recompute writes no values of its own; the calc step computes every calculated column of the row
      try {
        await writer.write(tx, meta, rec.id, {}, 'recompute', SYSTEM_ACTOR, { calc: 'all', events: 'page', updateOnly: true, ...(target ? { skipHistory: target.physicalName } : {}), ...(isFrozen && target ? { calcOnly: target.key } : {}) });
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') continue; // gone or archived under us: nothing to fill, never an insert
        throw err;
      }
    }
    if (target) await markLockedStale(tx, ws, p.tableId, recs.filter((r) => frozen.includes(r.id)), target.key, null);
    return frozen;
  }

  /** The last row id of the run's finished chunk (same transaction as the chunk): a restarted message resumes after it. */
  async #advanceCursor(tx: Transaction<DB>, ws: string, p: CalcBackfillPayload, cursor: string): Promise<void> {
    await sql`
      update public.data_columns set calc_cursor = ${cursor}::uuid
      where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid and table_id = ${p.tableId}::uuid and calc_run = ${p.runId}::uuid`.execute(tx);
  }

  async #enqueueNext(tx: Transaction<DB>, ws: string, p: CalcBackfillPayload, cursor: string, msg: QueueMessage): Promise<void> {
    const payload: CalcBackfillPayload = { ...p, afterId: cursor };
    await this.jobs.enqueue(tx, {
      workspaceId: ws,
      kind: CALC_BACKFILL_KIND,
      jobId: uuidv7(),
      idempotencyKey: pageKey(p.columnId, p.runId, cursor),
      depth: msg.depth,
      rootRunId: msg.rootRunId,
      payload,
    });
  }

  /** `ready`, only for the run that still owns the column (its run id, same calc, still `computing`). */
  async #markReady(tx: Transaction<DB>, ws: string, p: CalcBackfillPayload): Promise<void> {
    await sql`
      update public.data_columns set calc_status = 'ready', calc_run = null, calc_cursor = null, updated_at = now()
      where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid and table_id = ${p.tableId}::uuid
        and deleted_at is null and calc is not null and md5(calc::text) = ${p.calcHash} and calc_run = ${p.runId}::uuid and calc_status = 'computing'`.execute(tx);
  }

  async finish(_tx: Transaction<DB>, result: void | Reconcile): Promise<{ ok: true } | { retryInSeconds: number }> {
    // perform was skipped (`stale_in_flight` / `request_changed`): recorded retry; the next delivery prepares again
    if (isReconcile(result)) return { retryInSeconds: 1 };
    return { ok: true };
  }

  /** Dead (retries exhausted or too old): the column is `failed` with the reason on the audit entry, unless the column moved on. */
  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    const p = this.#payload(msg);
    if (p === null) return;
    const ws = msg.workspaceId;
    const tx = ctx.tx;
    const failed = await withRole(tx, 'wb_app', async () =>
      (
        await sql<{ key: string }>`
          update public.data_columns set calc_status = 'failed', calc_run = null, calc_cursor = null, updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${p.columnId}::uuid and table_id = ${p.tableId}::uuid
            and deleted_at is null and calc is not null and md5(calc::text) = ${p.calcHash} and calc_run = ${p.runId}::uuid and calc_status = 'computing'
          returning key`.execute(tx)
      ).rows[0],
    );
    if (!failed) return; // gone, changed since, or already settled: nothing to say about this run
    await writeDdlAudit(tx, systemContext(ws, ctx.requestId), {
      action: 'column.calc_failed',
      targetType: 'column',
      targetId: p.columnId,
      data: { tableId: p.tableId, key: failed.key, reason: deadReason('calc_backfill', error), afterId: p.afterId },
    });
  }
}
