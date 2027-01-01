import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { InflowSync, TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { withoutFunctionAudit } from '../../functions/audit-scope';
import { PlatformError } from '../../../common/errors';
import { runInJobScope, type TenantContext } from '../../../common/request-context';
import { afterCommitMark, afterCommitRollbackTo } from '../../../db/after-commit';
import type { DB } from '../../../db/schema.generated';
import { uniqueModeOf } from '../../tables/ddl/column-types';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { JOBS_CONFIG, type JobsConfig } from '../../jobs/jobs.config';
import { JobsService } from '../../jobs/jobs.service';
import { RetryLaterError } from '../../jobs/retry-later.error';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import { TableCatalog } from '../../tables/table-catalog';
import { mapRecord, type MappedRecord } from '../mapping/mapping';
import { InflowMatchResolver } from '../mapping/match-resolver';
import { InflowRuleLogic } from '../runtime/rule-logic';
import { InflowSyncsService, SYNC_COLUMNS, type SyncRow } from '../syncs/syncs.service';
import { InflowAlerts } from '../runtime/alerts';
import { failRunOfDeadMessage } from '../runtime/dead-letter';
import { InflowLimits, type InflowLimitValues } from '../runtime/http';
import { InflowJobHooks } from '../runtime/job-hooks';
import { RowEvents } from '../../rows/row-events';
import { InflowRunNotifier } from '../runtime/run-notify';
import { InflowRunSteps, isLive } from '../runtime/run-steps';
import { RUN_COLUMNS, type RunRow } from '../runtime/runs.service';
import { InflowUpserter, normalizeKey, type UpsertCounts } from '../runtime/upserter';
import { type CsvCursor, CsvCursorSchema, csvChunkMessage } from './csv-messages';
import { type CsvChunk, detectDelimiter, readCsvChunk } from './csv-reader';
import { CsvSourceError, InflowCsvSource } from './csv-source';

const ChunkPayloadSchema = z.object({ syncId: z.guid(), runId: z.guid(), pageNo: z.number().int().min(0), priorFailures: z.number().int().min(0).optional() });

/** What `prepare` decided: read this chunk, by its stored cursor (the download is `perform`, with no transaction open). */
export interface CsvPlan extends PreparedBase {
  workspaceId: string;
  syncId: string;
  runId: string;
  pageNo: number;
  cursor: CsvCursor;
  /** (CE-M6) A dry run's transforms write no `function_results` row. */
  dryRun: boolean;
  /** The run's starter: whose reach decides what a `matchBy` reference may find (null: the sync's own). */
  startedBy: string | null;
  sync: InflowSync;
  table: TableMeta;
}

/** What `perform` returns: the parsed, mapped chunk, or the reason the run cannot go on. */
export interface ReadChunk {
  plan: CsvPlan;
  records: Record<string, string>[];
  /** The file line of each record, for error references. */
  lines: number[];
  mapped: MappedRecord[];
  rowErrors: CsvChunk['rowErrors'];
  /** The next chunk's cursor, or null at the end of the file. */
  next: CsvCursor | null;
  /** A fault after which the file cannot be read on: the chunk's rows commit, then the run fails with this text. */
  fatal: string | null;
  failure: string | null;
}

/**
 * Track E Task 12: the `inflow.csv_chunk` worker (`inflow_jobs`). A CSV run is a chain of these messages; each reads up
 * to `csvChunkRows` (5,000) records from a byte offset of the uploaded object, maps and upserts them through the same
 * `InflowUpserter` as REST pages, records the chunk in `inflow_run_pages`, and enqueues the next chunk or
 * `inflow.finish`, all in one transaction, so a message delivered twice commits once. Three phases like the page worker
 * (Rev 7 H1, Task 8b's protocol; messages carry no `jobs` row, `jobId` is ''):
 * - `prepare`: capacity pause first (`assertCapacity`, never an attempt), lock the run, ignore a run that is over or a
 *   chunk already committed, chunk 0 starts the run (quota and upsert-key checks), return the chunk's stored cursor.
 * - `perform` (no transaction): a ranged download of the object with the secret key (`InflowCsvSource`), parse, map.
 *   Only one chunk is ever in memory.
 * - `finish`: re-lock, re-read the ledger row, upsert, count parse errors as failed rows (`rowRef {line}`, no cell
 *   content in the reason), write the counters, publish ONE `rows.upserted`, enqueue the next message.
 *
 * Storage and network failures throw `RetryLaterError` (N backs off and dead-letters after `maxAttempts`, when
 * `onDead` fails the run); a vanished object fails the run. Logs and errors never carry file content.
 */
@Injectable()
@QueueConsumer('inflow_jobs', { kinds: ['inflow.csv_chunk'] })
export class InflowCsvWorker implements QueueHandler<CsvPlan, ReadChunk> {
  constructor(
    private readonly syncs: InflowSyncsService,
    private readonly catalog: TableCatalog,
    private readonly upserter: InflowUpserter,
    private readonly source: InflowCsvSource,
    private readonly jobs: JobsService,
    private readonly rowEvents: RowEvents,
    private readonly hooks: InflowJobHooks,
    private readonly alerts: InflowAlerts,
    private readonly runNotifier: InflowRunNotifier,
    private readonly steps: InflowRunSteps,
    private readonly ruleLogic: InflowRuleLogic,
    private readonly matches: InflowMatchResolver,
    @Inject(InflowLimits) private readonly limits: InflowLimitValues,
    @Inject(JOBS_CONFIG) private readonly jobsConfig: JobsConfig,
  ) {}

  async prepare(tx: Transaction<DB>, msg: { workspaceId: string; payload: unknown }, ctx: JobContext): Promise<CsvPlan | null> {
    const ws = msg.workspaceId;
    const parsed = ChunkPayloadSchema.safeParse(msg.payload);
    if (!parsed.success) throw new PlatformError('validation_failed', 'Invalid inflow.csv_chunk payload', { issues: parsed.error.issues });
    const { syncId, runId, pageNo } = parsed.data;
    const priorFailures = parsed.data.priorFailures ?? 0;

    // Producer backpressure (Rev 7 H8), before any row lock: `assertCapacity` opens its own connection. A pause is caught
    // so this transaction can commit the `paused` status and its progress stamp (Rev 7b F6), and acted on below.
    let capacityPause: number | null = null;
    try {
      await this.jobs.assertCapacity(ws, { producer: 'inflow' });
    } catch (e) {
      if (!(e instanceof RetryLaterError && !e.countsAsAttempt)) throw e;
      capacityPause = e.delaySeconds;
    }

    const run = (await tx
      .selectFrom('inflow_runs')
      .select([...RUN_COLUMNS])
      .where('workspace_id', '=', ws)
      .where('id', '=', runId)
      .forUpdate()
      .executeTakeFirst()) as RunRow | undefined;
    // gone (its sync was deleted), another sync's, or over (cancelled, failed, finished): nothing to read, ack
    if (!run || run.sync_id.toLowerCase() !== syncId.toLowerCase() || !isLive(run.status)) return null;

    const syncRow = (await tx.selectFrom('inflow_syncs').select([...SYNC_COLUMNS]).where('workspace_id', '=', ws).where('id', '=', syncId).executeTakeFirst()) as SyncRow | undefined;
    if (!syncRow) return null;
    const connector = await tx.selectFrom('inflow_connections').select('connector_key').where('workspace_id', '=', ws).where('id', '=', syncRow.connection_id).executeTakeFirst();
    if (connector?.connector_key !== 'csv') {
      await this.alerts.failRun(tx, runId, 'invalid_config: This sync is not a CSV import.');
      return null;
    }

    const page = (
      await sql<{ status: string; cursor: string | null }>`
        select status, cursor from public.inflow_run_pages
        where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and page_no = ${pageNo}::int for update`.execute(tx)
    ).rows[0];
    if (page?.status === 'committed') return null;
    if (!page) throw new PlatformError('internal', `Chunk ${pageNo} of run ${runId} has no ledger row`, { runId });

    // A capacity pause re-sends the message as a fresh copy, which restarts N's delivery count: failures before it travel in the payload.
    if (priorFailures > 0 && priorFailures + ctx.attempt > this.jobsConfig.maxAttempts) {
      await this.alerts.failRun(tx, runId, `dead_letter: the chunk failed ${priorFailures + ctx.attempt - 1} times (limit ${this.jobsConfig.maxAttempts}); waits for capacity do not reset the count`);
      return null;
    }

    if (!(await this.steps.begin(tx, ws, run, syncRow, pageNo))) return null;

    if (capacityPause !== null) {
      // nothing is read and no attempt is consumed
      await this.steps.pause(tx, ws, runId, csvChunkMessage(ws, syncId, runId, pageNo, priorFailures + ctx.attempt - 1), capacityPause);
      return null;
    }
    await this.steps.resume(tx, ws, run);

    const cursor = CsvCursorSchema.safeParse(JSON.parse(page.cursor ?? 'null'));
    if (!cursor.success) throw new PlatformError('internal', `Chunk ${pageNo} of run ${runId} has no valid cursor`, { runId });
    // defence in depth: the import endpoint already refused any other path, and a stored cursor is not trusted either
    if (!cursor.data.path.toLowerCase().startsWith(`${ws}/${syncId}/`.toLowerCase())) {
      await this.alerts.failRun(tx, runId, 'bad_path: The file is not one of this sync\'s uploads.');
      return null;
    }
    const table = await this.catalog.load(tx, syncRow.table_id, { workspaceId: ws });
    return {
      requestHash: createHash('sha256').update(`${syncId}:${pageNo}:${cursor.data.path}:${cursor.data.offset}`).digest('hex'),
      idempotent: true, // a ranged read by a stored offset can be repeated
      workspaceId: ws,
      syncId,
      runId,
      pageNo,
      cursor: cursor.data,
      dryRun: run.dry_run,
      startedBy: run.started_by,
      sync: this.syncs.toDTO(syncRow),
      table,
    };
  }

  perform(plan: CsvPlan, ctx: PerformContext): Promise<ReadChunk> {
    return runInJobScope(plan.workspaceId, () => this.#perform(plan, ctx));
  }

  async #perform(plan: CsvPlan, ctx: PerformContext): Promise<ReadChunk> {
    const chunk = await this.#read(plan, ctx);
    if (chunk.failure === null) await this.hooks.afterPerform?.({ kind: 'inflow.csv_chunk', runId: plan.runId, pageNo: plan.pageNo });
    return chunk;
  }

  async #read(plan: CsvPlan, ctx: PerformContext): Promise<ReadChunk> {
    const failed = (failure: string): ReadChunk => ({ plan, records: [], lines: [], mapped: [], rowErrors: [], next: null, fatal: null, failure });
    const { cursor } = plan;
    try {
      await this.source.assertUnchanged(cursor);
      const delimiter = cursor.delimiter ?? detectDelimiter(await this.source.firstLine(cursor.path, ctx.signal, cursor));
      const stream = await this.source.open(cursor.path, cursor.offset, undefined, ctx.signal, cursor);
      const chunk = await readCsvChunk(stream, {
        offset: cursor.offset,
        headers: cursor.headers,
        delimiter,
        hasHeader: cursor.hasHeader,
        maxRows: this.limits.csvChunkRows,
        startLine: cursor.line,
      });
      const tctx: TenantContext = { workspaceId: plan.workspaceId, actor: this.steps.actor(plan.syncId), requestId: ctx.requestId };
      const run = this.steps.transformRunner(tctx, { audit: !plan.dryRun });
      let mapped: MappedRecord[] = [];
      const logic = await this.ruleLogic.forRecords(tctx, plan.sync, chunk.records, undefined, plan.table.table.columns);
      for (const record of chunk.records) mapped.push(await mapRecord(record, plan.sync, plan.table.table.columns, run, logic));
      // references to another table's rows resolve now (one query per link column), then each record is sealed
      mapped = await this.matches.sealForRun({ workspaceId: plan.workspaceId, requestId: ctx.requestId, startedBy: plan.startedBy, sync: plan.sync, table: plan.table, records: mapped, logic });
      logic?.hashKey?.fill(0); // the row-hash key is only needed while the page maps
      const next: CsvCursor | null =
        chunk.nextOffset === null ? null : { ...cursor, delimiter, headers: chunk.headers, offset: chunk.nextOffset, line: chunk.nextLine };
      return { plan, records: chunk.records, lines: chunk.lines, mapped, rowErrors: chunk.rowErrors, next, fatal: chunk.fatal, failure: null };
    } catch (e) {
      if (e instanceof CsvSourceError) {
        if (e.kind === 'missing') return failed(`not_uploaded: ${e.message}`);
        if (e.kind === 'changed') return failed(`file_changed: ${e.message}`);
        throw new RetryLaterError(e.retryAfterSec ?? 0, e.message);
      }
      // a configuration fault (an unsupported source path, an unknown key column) will not fix itself on a retry
      if (e instanceof PlatformError && (e.code === 'invalid_config' || e.code === 'not_found')) return failed(`${e.code}: ${e.message}`);
      // never pass on a parser message: it may quote a cell
      const code = (e as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && /^(CSV_|INVALID_|CSV)/.test(code)) throw new Error(`The CSV could not be read (${code}).`);
      throw e;
    }
  }

  finish(tx: Transaction<DB>, read: ReadChunk | Reconcile, msg: { workspaceId: string }, _ctx: JobContext): Promise<void> {
    return runInJobScope(msg.workspaceId, () => this.#finish(tx, read, msg, _ctx));
  }

  async #finish(tx: Transaction<DB>, read: ReadChunk | Reconcile, msg: { workspaceId: string }, _ctx: JobContext): Promise<void> {
    if (isReconcile(read)) return; // chunk messages have no jobs row, so N never reconciles them
    const { plan } = read;
    const ws = msg.workspaceId;
    const { runId, pageNo, syncId } = plan;

    const run = (await tx
      .selectFrom('inflow_runs')
      .select([...RUN_COLUMNS])
      .where('workspace_id', '=', ws)
      .where('id', '=', runId)
      .forUpdate()
      .executeTakeFirst()) as RunRow | undefined;
    if (!run || !isLive(run.status)) return; // cancelled or failed meanwhile: drop the chunk
    const page = (
      await sql<{ status: string }>`
        select status from public.inflow_run_pages
        where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and page_no = ${pageNo}::int for update`.execute(tx)
    ).rows[0];
    if (!page || page.status === 'committed') return; // committed by another delivery: it wins

    if (read.failure !== null) {
      await this.alerts.failRun(tx, runId, read.failure);
      return;
    }

    // (CE-M6) a dry run runs the real write path under a savepoint it always rolls back, so the counts and the error rows are
    // exactly a real run's and nothing is kept; keys met in an earlier chunk are tracked outside it (`inflow_dry_run_keys`)
    const dry = run.dry_run;
    let mapped = read.mapped;
    let repeated = 0;
    if (dry) {
      const seen = await this.#markDryRunKeys(tx, ws, runId, plan, read.mapped);
      mapped = seen.mapped;
      repeated = seen.repeated;
    }
    let counts: UpsertCounts;
    const hookMark = afterCommitMark(tx);
    await sql`savepoint inflow_csv_chunk`.execute(tx);
    try {
      // a dry run's Function calls (transforms, on_create start checks, effects, fired transitions) write no `function_results`
      const upsert = (): Promise<UpsertCounts> => this.upserter.upsertBatch(tx, plan.table, plan.sync, runId, mapped, read.records, {
        // a mapping or validation error points at the file line (and the key, when the record has one), never a chunk index
        rowRef: (i, key) => (key === null ? { line: read.lines[i] } : { line: read.lines[i], key }),
      });
      counts = await (dry ? withoutFunctionAudit(upsert) : upsert());
      await sql`${sql.raw(dry ? 'rollback to' : 'release')} savepoint inflow_csv_chunk`.execute(tx);
      if (dry) afterCommitRollbackTo(tx, hookMark);
      counts.unchanged += repeated;
    } catch (e) {
      await sql`rollback to savepoint inflow_csv_chunk`.execute(tx);
      afterCommitRollbackTo(tx, hookMark);
      if (e instanceof PlatformError && e.code === 'quota_exceeded') {
        // nothing of the chunk is kept; retrying cannot help before the quota resets
        await this.alerts.failRun(tx, runId, `quota_exceeded: ${e.message}`);
        return;
      }
      throw e;
    }

    // records the parser refused count as failed rows, with the line (never the cells) as their reference
    for (const e of read.rowErrors) counts.errors.push({ rowRef: { line: e.line }, reason: e.reason, sample: null });
    counts.failed += read.rowErrors.length;
    await this.steps.writeErrors(tx, ws, runId, counts, []);

    await sql`
      update public.inflow_runs
         set pages = pages + 1, rows_inserted = rows_inserted + ${counts.inserted}::int, rows_updated = rows_updated + ${counts.updated}::int,
             rows_unchanged = rows_unchanged + ${counts.unchanged}::int, rows_failed = rows_failed + ${counts.failed}::int,
             status = 'running', last_progress_at = now()
       where workspace_id = ${ws}::uuid and id = ${runId}::uuid`.execute(tx);
    await sql`
      update public.inflow_run_pages
         set status = 'committed', rows = ${counts.inserted + counts.updated + counts.unchanged + counts.failed}::int, committed_at = now()
       where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and page_no = ${pageNo}::int`.execute(tx);
    if (!dry) await this.rowEvents.publishPage(tx, plan.table, counts.rowIds, { origin: 'inflow', actorId: null, syncRunId: runId });

    if (read.fatal !== null) {
      // the rows before the fault are kept; the rest of the file cannot be read
      await this.alerts.failRun(tx, runId, `malformed_csv: ${read.fatal}`);
    } else if (read.next !== null) {
      const n = pageNo + 1;
      await sql`
        insert into public.inflow_run_pages (workspace_id, run_id, page_no, cursor, status)
        values (${ws}::uuid, ${runId}::uuid, ${n}::int, ${JSON.stringify(read.next)}, 'pending')
        on conflict do nothing`.execute(tx);
      await this.jobs.enqueue(tx, csvChunkMessage(ws, syncId, runId, n));
    } else {
      await this.jobs.enqueue(tx, {
        workspaceId: ws,
        kind: 'inflow.finish',
        jobId: '',
        idempotencyKey: `${runId}:finish`,
        depth: 0,
        rootRunId: null,
        payload: { syncId, runId },
      });
    }
    this.runNotifier.notifyRun(tx, ws, runId);
  }

  /**
   * (Dry run) Claims the upsert keys of this chunk in the run's scratch set. A key already claimed (an earlier chunk, or an earlier
   * record of this one) is a repeat: a real run would count it unchanged, so it is reported unchanged here and hidden from the
   * write path (`skipped`), which cannot see earlier chunks' keys because nothing of them was kept.
   */
  async #markDryRunKeys(tx: Transaction<DB>, ws: string, runId: string, plan: CsvPlan, mapped: MappedRecord[]): Promise<{ mapped: MappedRecord[]; repeated: number }> {
    const keyCol = plan.sync.upsertKeyColumnId === null ? null : [...plan.table.columnsByKey.values()].find((c) => c.id === plan.sync.upsertKeyColumnId);
    if (!keyCol) return { mapped, repeated: 0 };
    const mode = uniqueModeOf(keyCol.type);
    const norm = mapped.map((m) => (m.skipped || m.key === null || Object.keys(m.errors).length > 0 ? null : normalizeKey(m.key, mode)));
    const keys = [...new Set(norm.filter((k): k is string => k !== null))];
    if (keys.length === 0) return { mapped, repeated: 0 };
    const fresh = new Set(
      (
        await sql<{ key: string }>`
          insert into public.inflow_dry_run_keys (workspace_id, run_id, key)
          select ${ws}::uuid, ${runId}::uuid, k from unnest(${keys}::text[]) as k
          on conflict do nothing returning key`.execute(tx)
      ).rows.map((r) => r.key),
    );
    let repeated = 0;
    const out = mapped.map((m, i) => {
      const k = norm[i];
      if (k === null || k === undefined) return m;
      if (fresh.delete(k)) return m;
      repeated += 1;
      return { ...m, skipped: true };
    });
    return { mapped: out, repeated };
  }

  /** A chunk dead after the retry budget fails its run (N runs this in the finishing transaction). */
  async onDead(msg: { workspaceId: string; payload: unknown }, error: string, ctx: JobContext): Promise<void> {
    await failRunOfDeadMessage(this.alerts, msg, error, ctx);
  }
}
