import { addTraceKeys, linkStep } from '../../../db/trace-links';
import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { InflowRun, InflowRunStatus, SyncMapping } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { AuditService } from '../../workspace/audit.service';
import type { DB } from '../../../db/schema.generated';
import { JobsService } from '../../jobs/jobs.service';
import { TableCatalog } from '../../tables/table-catalog';
import { assertMatchColumnsReady } from '../syncs/match-ready';
import { assertUpsertKeyReady } from '../syncs/upsert-key';
import { type CsvCursor, CsvCursorSchema, csvChunkMessage, csvPinMatches } from '../csv/csv-messages';
import { StorageService } from '../../../common/storage/storage.service';
import { IMPORT_BUCKET } from '../csv/csv-source';
import { dropDryRunKeys, ensureNextRun } from './errors';
import { InflowRunNotifier } from './run-notify';
import { InflowQuotas } from './quotas';

export type RunTrigger = 'manual' | 'schedule' | 'webhook' | 'csv';

export interface RunRow {
  id: string;
  sync_id: string;
  trigger: string;
  status: string;
  last_progress_at: Date | string | null;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  pages: number;
  rows_inserted: number;
  rows_updated: number;
  rows_unchanged: number;
  rows_failed: number;
  error: string | null;
  cursor_before: string | null;
  cursor_after: string | null;
  dry_run: boolean;
  started_by: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  approved_run_id: string | null;
  would_archive: number | null;
  would_delete: number | null;
}

/** (CE-M6) A dry run can be approved this long after it finished; a stale rehearsal says little about today's file and sync. */
export const DRY_RUN_APPROVAL_MAX_AGE_HOURS = 24;

/** The sync columns that decide what a CSV import does to the table. Not `cursor_value`, `enabled`, `require_approval` or the schedule: those move without changing what the file would do. */
const CONFIG_HASH_COLUMNS = ['table_id', 'connection_id', 'stream', 'params', 'filters', 'mapping', 'upsert_key_column_id', 'mode', 'cursor_field', 'on_delete', 'as_of'] as const;

/** (CE-M6) A fingerprint of the sync's import-relevant configuration, kept on a dry run so an approval can refuse when it changed. */
export function syncConfigHash(sync: Record<(typeof CONFIG_HASH_COLUMNS)[number], unknown>): string {
  return createHash('sha256').update(JSON.stringify(CONFIG_HASH_COLUMNS.map((c) => sync[c] ?? null))).digest('hex');
}

export const RUN_COLUMNS = [
  'id', 'sync_id', 'trigger', 'status', 'last_progress_at', 'started_at', 'finished_at', 'pages', 'rows_inserted',
  'rows_updated', 'rows_unchanged', 'rows_failed', 'error', 'cursor_before', 'cursor_after', 'dry_run', 'started_by',
  'approved_by', 'approved_at', 'approved_run_id', 'would_archive', 'would_delete',
] as const;

const iso = (v: Date | string | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());

export function toRunDTO(r: RunRow): InflowRun {
  return {
    id: r.id,
    syncId: r.sync_id,
    trigger: r.trigger,
    status: r.status as InflowRunStatus,
    lastProgressAt: iso(r.last_progress_at),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    pages: r.pages,
    rowsInserted: r.rows_inserted,
    rowsUpdated: r.rows_updated,
    rowsUnchanged: r.rows_unchanged,
    rowsFailed: r.rows_failed,
    error: r.error,
    cursorBefore: r.cursor_before,
    cursorAfter: r.cursor_after,
    dryRun: r.dry_run,
    startedBy: r.started_by,
    approvedBy: r.approved_by,
    approvedAt: iso(r.approved_at),
    approvedRunId: r.approved_run_id,
    wouldArchive: r.would_archive,
    wouldDelete: r.would_delete,
  };
}

/** The page-0 message of a run (E-internal payload; no `jobs` row, so `jobId` is '' and the page ledger fences re-runs). */
export const pageMessage = (workspaceId: string, syncId: string, runId: string, pageNo: number, priorFailures = 0) => ({
  workspaceId,
  kind: 'inflow.page' as const,
  jobId: '',
  idempotencyKey: `${runId}:page:${pageNo}`,
  depth: 0,
  rootRunId: null,
  // failed deliveries carried across a re-send that restarts the delivery count (an empty token bucket): see the page worker
  payload: priorFailures > 0 ? { syncId, runId, pageNo, priorFailures } : { syncId, runId, pageNo },
});

/**
 * Inflow runs (Track E Task 8): starting a run ("Run now", and the webhook and CSV triggers of Tasks 12 and 13) and
 * cancelling one. The scheduled trigger inserts its run in SQL (`private.enqueue_due_syncs`); the page worker
 * (`InflowPageWorker`) does everything after that.
 */
@Injectable()
export class InflowRunsService {
  constructor(
    private readonly db: DbService,
    private readonly jobs: JobsService,
    private readonly quotas: InflowQuotas,
    private readonly catalog: TableCatalog,
    private readonly runNotifier: InflowRunNotifier,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Inserts a `queued` run and enqueues its page 0 in one transaction. Under the sync's row lock (so it also serialises
   * against `enqueue_due_syncs`, which skips a locked sync): `404` for a sync of another workspace, `409 sync_running`
   * while a run is queued, running or paused, `409 upsert_key_not_ready` when the upsert key is no longer `unique` with a
   * finished index (Rev 7b F10; no run row), `409 match_column_not_ready` likewise for a `matchBy` column, `429 quota_exceeded` at `runs_per_hour`. A CSV import passes its first
   * chunk's cursor: the run starts at `inflow.csv_chunk` instead of `inflow.page` (Task 12). `opts.dryRun` (CSV only,
   * CE-M6) makes it a dry run: the same chunk chain, nothing written. A sync with `require_approval` refuses a real CSV import
   * (`403 four_eyes`) unless it comes from `approveDryRun` (`opts.approved`).
   */
  startRun(ctx: TenantContext, syncId: string, trigger: RunTrigger, csv?: CsvCursor, opts: { dryRun?: boolean; approved?: boolean; auditImport?: boolean } = {}): Promise<InflowRun> {
    return this.db.withTenant(ctx, (tx) => this.#startRunIn(tx, ctx, syncId, trigger, csv, opts));
  }

  async #startRunIn(tx: Transaction<DB>, ctx: TenantContext, syncId: string, trigger: RunTrigger, csv: CsvCursor | undefined, opts: { dryRun?: boolean; approved?: boolean; auditImport?: boolean }): Promise<InflowRun> {
    {
      const ws = ctx.workspaceId;
      const sync = await tx
        .selectFrom('inflow_syncs')
        .select(['id', 'table_id', 'upsert_key_column_id', 'cursor_value', 'mode', 'require_approval', ...CONFIG_HASH_COLUMNS])
        .where('workspace_id', '=', ws)
        .where('id', '=', syncId)
        .forUpdate()
        .executeTakeFirst();
      if (!sync) throw new PlatformError('not_found', 'Not found');
      if (trigger === 'manual') {
        // csv and webhook connections push: "Run now" has no source to fetch (a CSV run starts with an upload)
        const conn = await tx
          .selectFrom('inflow_syncs as s')
          .innerJoin('inflow_connections as c', (j) => j.onRef('c.workspace_id', '=', 's.workspace_id').onRef('c.id', '=', 's.connection_id'))
          .select('c.connector_key')
          .where('s.workspace_id', '=', ws)
          .where('s.id', '=', sync.id)
          .executeTakeFirst();
        if (conn && (conn.connector_key === 'csv' || conn.connector_key === 'webhook')) {
          throw new PlatformError('invalid_config', `A ${conn.connector_key} sync cannot be run by hand: it runs when data is pushed to it.`);
        }
      }
      // (CE-M6) under the sync's lock: a flagged sync takes a CSV file only as a dry run or from an approved one
      if (trigger === 'csv' && opts.dryRun !== true && sync.require_approval && opts.approved !== true) {
        throw new PlatformError('four_eyes', 'This sync needs a dry run first, approved by a second person.', { syncId: sync.id });
      }
      syncId = sync.id; // the row's canonical (lower-case) id: an upper-case route id must not leave the messages unmatched

      const active = await tx
        .selectFrom('inflow_runs')
        .select('id')
        .where('workspace_id', '=', ws)
        .where('sync_id', '=', syncId)
        .where('status', 'in', ['queued', 'running', 'paused'])
        .limit(1)
        .executeTakeFirst();
      if (active) throw new PlatformError('sync_running', 'A run of this sync is already in progress.', { runId: active.id });

      if (sync.upsert_key_column_id !== null) {
        const table = await this.catalog.load(tx, sync.table_id, { workspaceId: ws });
        const key = table.table.columns.find((c) => c.id === sync.upsert_key_column_id);
        if (!key) throw new PlatformError('invalid_config', 'The upsert key column does not exist on this table.', { upsertKeyColumnId: sync.upsert_key_column_id });
        await assertUpsertKeyReady(tx, table, key.key);
      }
      await assertMatchColumnsReady(tx, ws, (sync.mapping ?? []) as SyncMapping[]);
      await this.quotas.assertRunAllowed(tx, ws);

      const run = await this.#insertRun(tx, ws, syncId, trigger, sync.mode === 'incremental' ? sync.cursor_value : null, ctx.actor.userId, opts.dryRun === true ? syncConfigHash(sync) : null);
      if (csv) {
        // a CSV run's page 0 is its first chunk: the ledger row carries the file and the offset (Task 12)
        await sql`
          insert into public.inflow_run_pages (workspace_id, run_id, page_no, cursor, status)
          values (${ws}::uuid, ${run.id}::uuid, 0, ${JSON.stringify(csv)}, 'pending')`.execute(tx);
        await this.jobs.enqueue(tx, csvChunkMessage(ws, syncId, run.id, 0));
        // `opts.auditImport` (the upload route): the entry commits with the run, so no import exists without it
        if (opts.auditImport === true) {
          await this.audit.write(tx, ctx, {
            action: 'inflow_sync.csv_import',
            targetType: 'inflow_sync',
            targetId: syncId,
            data: { runId: run.id, syncId, path: csv.path, dryRun: opts.dryRun === true },
          });
        }
      } else {
        await this.jobs.enqueue(tx, pageMessage(ws, syncId, run.id, 0));
      }
      return toRunDTO(run);
    }
  }

  /** `409 run_not_running` unless the run is queued, running or paused. Pages still queued are acked without fetching. */
  async cancel(ctx: TenantContext, runId: string): Promise<InflowRun> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const cur = await tx
        .selectFrom('inflow_runs')
        .select(['id', 'sync_id', 'status'])
        .where('workspace_id', '=', ws)
        .where('id', '=', runId)
        .forUpdate()
        .executeTakeFirst();
      if (!cur) throw new PlatformError('not_found', 'Not found');
      if (cur.status !== 'queued' && cur.status !== 'running' && cur.status !== 'paused') {
        throw new PlatformError('run_not_running', 'The run is not running.', { status: cur.status });
      }
      const row = await tx
        .updateTable('inflow_runs')
        .set({ status: 'cancelled', finished_at: sql<Date>`now()`, last_progress_at: sql<Date>`now()` })
        .where('workspace_id', '=', ws)
        .where('id', '=', runId)
        .returning([...RUN_COLUMNS])
        .executeTakeFirstOrThrow();
      await dropDryRunKeys(tx, ws, runId);
      await ensureNextRun(tx, ws, cur.sync_id);
      this.runNotifier.notifyRun(tx, ws, runId);
      return toRunDTO(row as RunRow);
    });
  }

  /**
   * (CE-M6) Approves a finished DRY run of a CSV import and starts the real import of the same file, in one transaction.
   * The approver must be a user other than the one who started the dry run (`403 four_eyes`; a dry run with no recorded
   * starter cannot be approved at all); only a `succeeded` or `partial` dry run can be approved (`409 conflict` otherwise),
   * only once, within `DRY_RUN_APPROVAL_MAX_AGE_HOURS` of finishing, and only while the sync's import configuration is the
   * one the dry run used (`409 conflict`, `reason: config_changed`). The file is the dry run's own first-chunk cursor and
   * its pinned storage generation and size: an upload overwritten since is refused here (`409 conflict`, `reason:
   * file_changed`) and, for the window between this check and the read, by every chunk of the real run. The real run goes
   * through the same checks as any import (`409 sync_running`, quota, upsert key); when they refuse, nothing is consumed
   * and the approval can be retried.
   */
  async approveDryRun(ctx: TenantContext, runId: string): Promise<InflowRun> {
    const approver = ctx.actor.userId;
    if (approver === null) throw new PlatformError('forbidden', 'Only a signed-in user can approve an import.');
    // Storage is asked outside any transaction (Rev 7 H1): read the pinned cursor, check the object, then decide under the locks
    const pinned = await this.db.withTenant(ctx, (tx) => this.#dryRunCursor(tx, ctx.workspaceId, runId));
    if (pinned !== null && pinned.generation !== undefined) await this.#assertFileUnchanged(pinned);
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const r = (await tx
        .selectFrom('inflow_runs')
        .select([...RUN_COLUMNS, 'config_hash'])
        .where('workspace_id', '=', ws)
        .where('id', '=', runId)
        .forUpdate()
        .executeTakeFirst()) as (RunRow & { config_hash: string | null }) | undefined;
      if (!r) throw new PlatformError('not_found', 'Not found');
      if (!r.dry_run || (r.status !== 'succeeded' && r.status !== 'partial')) {
        throw new PlatformError('conflict', 'Only a finished dry run can be approved.', { status: r.status, dryRun: r.dry_run });
      }
      if (r.approved_by !== null) throw new PlatformError('conflict', 'This dry run was already approved.', { approvedRunId: r.approved_run_id });
      // fail closed: a dry run whose starter is unknown cannot show that the approver is another person
      if (r.started_by === null || r.started_by.toLowerCase() === approver.toLowerCase()) {
        throw new PlatformError('four_eyes', 'A different person must approve this import than the one who ran the dry run.');
      }
      const finishedAt = r.finished_at === null ? 0 : new Date(r.finished_at).getTime();
      if (Date.now() - finishedAt > DRY_RUN_APPROVAL_MAX_AGE_HOURS * 3_600_000) {
        throw new PlatformError('conflict', `This dry run is older than ${DRY_RUN_APPROVAL_MAX_AGE_HOURS} hours; run it again.`, { reason: 'dry_run_expired' });
      }
      // the sync row is locked by #startRunIn below; read its configuration under the same lock first
      const sync = await tx
        .selectFrom('inflow_syncs')
        .select([...CONFIG_HASH_COLUMNS])
        .where('workspace_id', '=', ws)
        .where('id', '=', r.sync_id)
        .forUpdate()
        .executeTakeFirst();
      if (!sync) throw new PlatformError('not_found', 'Not found');
      if (r.config_hash === null || syncConfigHash(sync) !== r.config_hash) {
        throw new PlatformError('conflict', 'The sync was changed after this dry run; run it again to review the new configuration.', { reason: 'config_changed' });
      }
      const first = await this.#dryRunCursor(tx, ws, runId);
      if (!first) throw new PlatformError('conflict', 'This dry run has no file to import.');
      // the file is the dry run's own: the approver cannot swap it. Chunk 0 re-detects the delimiter and headers.
      const real = await this.#startRunIn(
        tx,
        ctx,
        r.sync_id,
        'csv',
        { path: first.path, hasHeader: first.hasHeader, delimiter: first.delimiter, headers: null, offset: 0, line: 0, ...(first.generation !== undefined ? { generation: first.generation } : {}), ...(first.size !== undefined ? { size: first.size } : {}) },
        { approved: true },
      );
      await tx.updateTable('inflow_runs').set({ approved_by: approver, approved_at: sql<Date>`now()`, approved_run_id: real.id }).where('workspace_id', '=', ws).where('id', '=', runId).execute();
      await this.audit.write(tx, ctx, { action: 'inflow_run.approved', targetType: 'inflow_run', targetId: runId, data: { realRunId: real.id, syncId: r.sync_id } });
      return real;
    });
  }

  async #dryRunCursor(tx: Transaction<DB>, ws: string, runId: string): Promise<CsvCursor | null> {
    const page0 = await sql<{ cursor: string | null }>`
      select cursor from public.inflow_run_pages where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and page_no = 0`.execute(tx);
    const parsed = CsvCursorSchema.safeParse(JSON.parse(page0.rows[0]?.cursor ?? 'null'));
    return parsed.success ? parsed.data : null;
  }

  /** `409 conflict` (`reason: file_changed`) when the object no longer has the generation and size the dry run pinned. */
  async #assertFileUnchanged(pin: CsvCursor): Promise<void> {
    let info: { size: number; generation: string | null } | null;
    try {
      info = await this.storage.objectInfo(IMPORT_BUCKET, pin.path);
    } catch {
      throw new PlatformError('internal', 'Storage could not be reached.');
    }
    if (info === null || !csvPinMatches(pin, info)) {
      throw new PlatformError('conflict', 'The uploaded file was replaced after the dry run; upload it again and run a new dry run.', { reason: 'file_changed' });
    }
  }

  async #insertRun(tx: Transaction<DB>, ws: string, syncId: string, trigger: RunTrigger, cursorBefore: string | null, startedBy: string | null, configHash: string | null): Promise<RunRow> {
    try {
      const row = (await tx
        .insertInto('inflow_runs')
        .values({ workspace_id: ws, sync_id: syncId, trigger, status: 'queued', cursor_before: cursorBefore, started_by: startedBy, dry_run: configHash !== null, config_hash: configHash })
        .returning([...RUN_COLUMNS])
        .executeTakeFirstOrThrow()) as RunRow;
      // (tracing) the action (or the schedule tick) started this run; its sync run id is a search key
      await linkStep(tx, ws, { kind: 'inflow_run', id: row.id }, trigger);
      await addTraceKeys(tx, ws, [{ kind: 'sync', refId: row.id }]);
      return row;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new PlatformError('sync_running', 'A run of this sync is already in progress.');
      throw e;
    }
  }
}
