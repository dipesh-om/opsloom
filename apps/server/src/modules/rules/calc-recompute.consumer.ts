import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { type CalcSpec, type QueueMessage, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { PlatformError } from '../../common/errors';
import { systemContext, SYSTEM_ACTOR } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { pagedChunks } from '../jobs/paged-chunks';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../jobs/three-phase';
import { RowEvents } from '../rows/row-events';
import { toCell } from '../rows/row-mapper';
import { RowWriter } from '../rows/row-writer';
import { tableRef } from '../tables/ddl/physical';
import { withRole } from '../tables/ddl/ddl-executor';
import { writeDdlAudit } from '../tables/ddl-audit';
import { CalcJobFailure, deadReason, failureCode } from '../tables/calc/calc-failure';
import { frozenRowIds, markLockedStale } from '../tables/calc/calc-locks';
import { CALC_RECOMPUTE_KIND, type CalcRecomputePayload, lockedRowsNote, parseCalcRecomputePayload, recomputeBaseKey, recomputePageKey } from '../tables/calc/calc-recompute-payload';
import { TableCatalog } from '../tables/table-catalog';
import { rowAsOf } from './calc-eval';
import { RulesService } from './rules.service';

// Track R Task 50 (spec 2026-09-30-rules-engine-design.md §7.4, §12.6): recomputes the stored cells of one calculated column
// (and, since a row is always computed whole, the other calculated columns of the same rows) after a rule version is
// published (`RuleRecomputeService`, rows whose `asOf` is on or after `fromDate`) or after a column's type or precision
// changed (`calcColumnsAfterRetype`, every live row). The pattern is the calc backfill's (tables/ddl/calc-backfill.consumer.ts):
//
//   A message is one page: the next `pageSize` ids after `afterId` (keyset, live rows only). The rows of the page whose date is in
//   range are written in chunks of `chunkSize`, each its own transaction under the table's SHARED advisory lock (the one RowWriter
//   takes, so DDL on the table queues behind a chunk). A message stops STARTING chunks once `budgetMs` of its own time is used
//   (checked before each chunk) and hands the rest on in a new message from its last finished id; a full page enqueues the next
//   page. Page keys hang off the run's key, so a repeated message is one job. A restart repeats a page: a row whose cells did
//   not move is not written, so a repeat is a no-op (no version bump, no history).
//
//   Rows go through `RowWriter.write(..., 'recompute', {calc: 'all', events: 'page', updateOnly})`: the same calc step, access
//   and checks as every write; history is written (origin 'recompute', `rule_ref` naming the one rule version whose cells
//   moved); `matchRowEvent` ignores recompute, so no automation runs. One `rows.upserted` page per chunk names the rows that
//   moved. A rule's own errors become row issues (inside the calc step). A failure of the machinery (`not_ready`, a database
//   error) throws: the chunk rolls back, the runner retries with backoff, and a dead message leaves an audit entry
//   (`column.calc_recompute_failed`). Nothing is ever written as an empty cell for it.
//
//   State locks: a row whose workflow state locks a calculated column (or a column a calculated column reads) is FROZEN: it is
//   left exactly as it is, never overwritten. Frozen rows are counted in the job log and listed (up to 20 ids, never a value)
//   in the audit entry `rows.calc_recompute_skipped`.
//
//   A message is stale, and ends quietly, when the table is archived or the column is gone, no longer calculated, or (when the
//   message carries `calcHash`) calculated by another spec: a changed calc is filled by its own backfill. A message of
//   another workspace finds no such table. A malformed payload is logged and dropped.
//
//   One message per workspace at a time (`perWorkspaceConcurrency: 1`).

export interface CalcRecomputeConfig {
  /** Ids covered by one message (keyset page). */
  pageSize: number;
  /** Rows written per transaction inside a message. */
  chunkSize: number;
  /** No new chunk is started once a message has used this long (the runner's deadline is the visibility timeout minus 5 s). */
  budgetMs?: number;
}

/** Test seams (mutable on the instance; production code never sets them). */
export interface CalcRecomputeHooks {
  /** Before a chunk's transaction is opened, with the ids it covers. */
  beforeChunk?(ids: string[]): Promise<void>;
  /** After a chunk committed. */
  afterChunk?(ids: string[]): Promise<void>;
  /** The clock the time budget reads (ms). */
  now?(): number;
}

const DEFAULT_BUDGET_MS = 25_000;
const DEFAULT_CONFIG: CalcRecomputeConfig = { pageSize: 5_000, chunkSize: 100, budgetMs: DEFAULT_BUDGET_MS };

interface Prepared extends PreparedBase {
  msg: QueueMessage;
}

interface Current {
  columnId: string;
  calc: CalcSpec;
}

@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [CALC_RECOMPUTE_KIND], perWorkspaceConcurrency: 1 })
export class CalcRecomputeConsumer implements QueueHandler<Prepared, void> {
  config: CalcRecomputeConfig = { ...DEFAULT_CONFIG };
  hooks: CalcRecomputeHooks = {};
  readonly #logger = new Logger(CalcRecomputeConsumer.name);

  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly rules: RulesService,
    private readonly events: RowEvents,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    private readonly moduleRef: ModuleRef,
  ) {}

  #writer = (): RowWriter => this.moduleRef.get(RowWriter, { strict: false });

  #payload(msg: QueueMessage): CalcRecomputePayload | null {
    const p = parseCalcRecomputePayload(msg.payload);
    if (p === null) this.#logger.warn(`calc_recompute ${msg.idempotencyKey}: malformed payload, dropped`);
    return p;
  }

  async prepare(_tx: Transaction<DB>, msg: QueueMessage): Promise<Prepared> {
    return { requestHash: createHash('sha256').update(JSON.stringify(msg.payload ?? null)).digest('hex'), idempotent: true, msg };
  }

  /** The column when this message is still about it: live table, live calculated column, and the calc the message was made for. */
  async #current(tx: Transaction<DB>, ws: string, p: CalcRecomputePayload): Promise<Current | null> {
    const row = (
      await sql<{ id: string; calc: CalcSpec; h: string }>`
        select c.id, c.calc, md5(c.calc::text) as h from public.data_columns c
        join public.data_tables t on t.workspace_id = c.workspace_id and t.id = c.table_id
        where c.workspace_id = ${ws}::uuid and c.table_id = ${p.tableId}::uuid and c.key = ${p.columnKey}
          and c.deleted_at is null and c.calc is not null and t.archived_at is null`.execute(tx)
    ).rows[0];
    if (!row) return null;
    if (p.calcHash !== null && row.h !== p.calcHash) return null;
    return { columnId: row.id, calc: row.calc };
  }

  async perform(prepared: Prepared, ctx: PerformContext): Promise<void> {
    try {
      await this.#perform(prepared, ctx);
    } catch (err) {
      // the job ledger, the audit entry and the server log get the class of the failure, never its text (a database error can embed a cell value)
      const code = failureCode(err);
      this.#logger.warn(`calc_recompute ${prepared.msg.idempotencyKey}: failed (${code})`);
      throw new CalcJobFailure('calc_recompute', code);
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

    // The page (live rows only) and the ids of it in range, read under the shared lock with the check that the message is current.
    const read = await this.db.withWorker(ws, ctx.requestId, async (tx) => {
      await sql`select pg_advisory_xact_lock_shared(hashtextextended(${p.tableId}::text, 0))`.execute(tx);
      const cur = await this.#current(tx, ws, p);
      if (cur === null) return null;
      const meta = await this.catalog.load(tx, p.tableId, { workspaceId: ws });
      const { rel, guard } = tableRef(meta);
      const asOfCol = cur.calc.asOf ? meta.columnsByKey.get(cur.calc.asOf.column) : undefined;
      if (cur.calc.asOf && (!asOfCol || asOfCol.deletedAt !== null)) return null; // the calc reads a column that is gone: nothing to compute by
      const tz = await this.rules.zone(tx, ws);
      const dateCol = asOfCol ? sql`, ${sql.id(asOfCol.physicalName)} as d` : sql``;
      const rows = (
        await sql<{ id: string; created_at: Date | string; d?: unknown }>`
          select id, created_at${dateCol} from ${rel}
          where ${guard} and archived_at is null and ${p.afterId === null ? sql`true` : sql`id > ${p.afterId}::uuid`}
          order by id limit ${pageSize}`.execute(tx)
      ).rows;
      const inRange = (r: (typeof rows)[number]): boolean => {
        if (p.fromDate === null) return true;
        const values = asOfCol && cur.calc.asOf ? { [cur.calc.asOf.column]: toCell(asOfCol, r.d) } : {};
        const day = rowAsOf(cur.calc.asOf ?? null, values, new Date(r.created_at).toISOString(), tz);
        return day !== null && day >= p.fromDate;
      };
      return { scanned: rows.map((r) => r.id), ids: rows.filter(inRange).map((r) => r.id) };
    });
    if (read === null) return;

    const chunks: string[][] = [];
    for (let k = 0; k < read.ids.length; k += chunkSize) chunks.push(read.ids.slice(k, k + chunkSize));
    const lastScanned = read.scanned.at(-1) ?? null;
    const fullPage = read.scanned.length === pageSize;
    const locked: string[] = [];

    // (`locked` only ever holds ids of chunks that COMMITTED: a chunk adds its own to `extra` for the audit written in its transaction)
    const auditLocked = async (tx: Transaction<DB>, extra: readonly string[] = []): Promise<void> => {
      const all = [...locked, ...extra];
      if (all.length === 0) return;
      this.#logger.warn(`calc_recompute ${p.tableId}.${p.columnKey}: ${all.length} row(s) left alone, locked by their state`);
      await writeDdlAudit(tx, systemContext(ws, ctx.requestId), {
        action: 'rows.calc_recompute_skipped',
        targetType: 'table',
        targetId: p.tableId,
        data: lockedRowsNote(p, all),
      });
    };
    // the run went stale part-way (the column changed, a newer publish took over): the rows already found frozen are still audited
    const auditStale = async (): Promise<void> => {
      if (locked.length > 0) await this.db.withWorker(ws, ctx.requestId, auditLocked);
    };
    const finish = async (tx: Transaction<DB>, next: string | null, extra: readonly string[] = []): Promise<void> => {
      await auditLocked(tx, extra);
      if (next !== null) await this.#enqueueNext(tx, ws, p, next, msg);
    };

    if (chunks.length === 0) {
      // nothing in range on this page: pass the page on (or end)
      if (fullPage) {
        await this.db.withWorker(ws, ctx.requestId, async (tx) => {
          await sql`select pg_advisory_xact_lock_shared(hashtextextended(${p.tableId}::text, 0))`.execute(tx);
          if (await this.#current(tx, ws, p)) await finish(tx, lastScanned);
        });
      }
      return;
    }

    await pagedChunks({
      tableId: p.tableId,
      chunks,
      run: (fn) => this.db.withWorker(ws, ctx.requestId, fn),
      isCurrent: async (tx) => (await this.#current(tx, ws, p)) !== null,
      writeChunk: (tx, ids) => this.#writeChunk(tx, ws, p, ids),
      onLastChunk: (tx, done) => finish(tx, fullPage ? lastScanned : null, done),
      handOff: (tx, last) => finish(tx, last),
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
   */
  async #writeChunk(tx: Transaction<DB>, ws: string, p: CalcRecomputePayload, ids: string[]): Promise<string[]> {
    const meta = await this.catalog.load(tx, p.tableId, { workspaceId: ws });
    const { rel, guard } = tableRef(meta);
    const recs = (await sql<Record<string, unknown> & { id: string }>`select * from ${rel} where ${guard} and id = any(${ids}::uuid[]) and archived_at is null order by id for update`.execute(tx)).rows;
    if (recs.length === 0) return [];
    const writer = this.#writer();
    const frozenIds = await frozenRowIds(tx, ws, meta, recs); // one query for the chunk
    const frozen: string[] = [];
    const moved: string[] = [];
    for (const rec of recs) {
      if (frozenIds.has(rec.id)) {
        frozen.push(rec.id);
        continue;
      }
      try {
        // `values` is empty: a recompute writes no values of its own; the calc step computes every calculated column of the row
        const out = await writer.write(tx, meta, rec.id, {}, 'recompute', SYSTEM_ACTOR, { calc: 'all', events: 'page', updateOnly: true });
        if (out.version !== Number(rec.version)) moved.push(rec.id);
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') continue; // gone or archived under us: never an insert
        throw err;
      }
    }
    // a frozen row reads stale: a `locked_stale` issue on the column (cells and version untouched)
    await markLockedStale(tx, ws, p.tableId, recs.filter((r) => frozenIds.has(r.id)), p.columnKey, p.ruleKey ? { key: p.ruleKey, versionNo: p.versionNo } : null);
    await this.events.publishPage(tx, meta, moved, { origin: 'recompute', actorId: null });
    return frozen;
  }

  async #enqueueNext(tx: Transaction<DB>, ws: string, p: CalcRecomputePayload, cursor: string, msg: QueueMessage): Promise<void> {
    const payload: CalcRecomputePayload = { ...p, afterId: cursor };
    await this.jobs.enqueue(tx, {
      workspaceId: ws,
      kind: CALC_RECOMPUTE_KIND,
      jobId: uuidv7(),
      idempotencyKey: recomputePageKey(recomputeBaseKey(msg.idempotencyKey), cursor),
      depth: msg.depth,
      rootRunId: msg.rootRunId,
      payload,
    });
  }

  async finish(_tx: Transaction<DB>, result: void | Reconcile): Promise<{ ok: true } | { retryInSeconds: number }> {
    if (isReconcile(result)) return { retryInSeconds: 1 };
    return { ok: true };
  }

  /** Dead (retries exhausted or too old): an audit entry with the reason; the rows keep the values they had. */
  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    const p = this.#payload(msg);
    if (p === null) return;
    const ws = msg.workspaceId;
    const tx = ctx.tx;
    const col = await withRole(tx, 'wb_app', async () =>
      (await sql<{ id: string }>`select id from public.data_columns where workspace_id = ${ws}::uuid and table_id = ${p.tableId}::uuid and key = ${p.columnKey} and deleted_at is null`.execute(tx)).rows[0],
    );
    if (!col) return; // the column is gone: nothing to say
    await writeDdlAudit(tx, systemContext(ws, ctx.requestId), {
      action: 'column.calc_recompute_failed',
      targetType: 'column',
      targetId: col.id,
      data: { tableId: p.tableId, columnKey: p.columnKey, ruleKey: p.ruleKey, versionNo: p.versionNo, reason: deadReason('calc_recompute', error), afterId: p.afterId },
    });
  }
}
