import { Inject, Injectable, Logger } from '@nestjs/common';
import type { TableMeta } from '@wb/types';
import { uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { JOBS_PORT, type JobsPort } from '../../../common/jobs/jobs.port';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { RowWriter } from '../../rows/row-writer';
import { TableCatalog } from '../../tables/table-catalog';
import { InflowAlerts } from './alerts';
import { InflowRunNotifier } from './run-notify';
import { failRunOfDeadMessage } from './dead-letter';
import { maxCursor } from './cursor';
import { dropDryRunKeys, ensureNextRun } from './errors';
import { dryRunMissingCountQuery } from './upserter';
import { uniqueModeOf } from '../../tables/ddl/column-types';
import { tableRef } from '../../tables/ddl/physical';

/** Delete candidates are read, archived or purged this many at a time. */
const DELETE_BATCH = 1000;

const logger = new Logger('InflowFinish');

interface FinishRun {
  status: string;
  rows_failed: number;
  cursor_after: string | null;
  dry_run: boolean;
}
interface FinishSync {
  table_id: string;
  mode: string;
  on_delete: string;
  cursor_value: string | null;
  cursor_field: string | null;
}

/**
 * The `inflow.finish` worker (`inflow_jobs`; no `jobs` row, `jobId` ''). The last page enqueues `inflow.finish
 * {syncId, runId}`; this ends the run in one transaction:
 * - locks the run and leaves it alone when it is over (cancelled, failed, or finished by an earlier delivery);
 * - `partial` when any row failed, else `succeeded`;
 * - only a `running` run finishes (any other status is ignored). On `succeeded` an incremental sync's `cursor_value` moves to the
 *   run's `cursor_after`, and a full sync's `on_delete` policy (`mark` archives, `delete` purges) applies to the rows
 *   it owns that this run did not see. A partial run touches neither, and a failed, cancelled or paused one never gets here;
 * - a DRY run (CE-M6) only ends: its status, the nudge and the removal of its scratch keys; none of the three below applies;
 * - writes the `inflow.run.*` event, the alert for a partial run and the realtime nudge (`InflowAlerts`).
 */
@Injectable()
@QueueConsumer('inflow_jobs', { kinds: ['inflow.finish'] })
export class InflowFinishWorker implements QueueHandler {
  constructor(
    private readonly alerts: InflowAlerts,
    private readonly runNotifier: InflowRunNotifier,
    private readonly writer: RowWriter,
    private readonly catalog: TableCatalog,
    /** A's ledgered producer: `wb_maintenance` messages need their `public.jobs` row (`JOBS_PORT`, TablesModule). */
    @Inject(JOBS_PORT) private readonly maintenance: JobsPort,
  ) {}

  async handle(msg: { workspaceId: string; payload: unknown }, ctx: JobContext): Promise<unknown> {
    const { syncId, runId } = (msg.payload ?? {}) as { syncId?: string; runId?: string };
    if (typeof syncId !== 'string' || typeof runId !== 'string') throw new PlatformError('validation_failed', 'Invalid inflow.finish payload');
    const ws = msg.workspaceId;
    const tx = ctx.tx;
    const run = (
      await sql<FinishRun>`
        select status, rows_failed, cursor_after, dry_run from public.inflow_runs
        where workspace_id = ${ws}::uuid and id = ${runId}::uuid and sync_id = ${syncId}::uuid for update`.execute(tx)
    ).rows[0];
    // only a running run finishes: cancelled, failed, over already, and a paused or queued one (its pages are not all in) are left alone
    if (!run || run.status !== 'running') return { ignored: true };

    const status = run.rows_failed > 0 ? 'partial' : 'succeeded';
    const counts = { archived: 0, deleted: 0 };
    if (run.dry_run) {
      // (CE-M6) a dry run only reports: no cursor, no delete policy, no `inflow.run.*` event or alert (an automation or an
      // on-call must not react to a rehearsal); its scratch keys go
      const would = status === 'succeeded' ? await this.#wouldRemove(tx, ws, syncId, runId) : { archive: null, delete: null };
      await dropDryRunKeys(tx, ws, runId);
      await sql`
        update public.inflow_runs set status = ${status}, finished_at = now(), last_progress_at = now(),
               would_archive = ${would.archive}::int, would_delete = ${would.delete}::int
        where workspace_id = ${ws}::uuid and id = ${runId}::uuid`.execute(tx);
      await ensureNextRun(tx, ws, syncId);
      this.runNotifier.notifyRun(tx, ws, runId);
      return { status, dryRun: true };
    }
    if (status === 'succeeded') {
      const sync = (
        await sql<FinishSync>`
          select table_id::text as table_id, mode, on_delete, cursor_value, cursor_field from public.inflow_syncs
          where workspace_id = ${ws}::uuid and id = ${syncId}::uuid for update`.execute(tx)
      ).rows[0];
      if (sync) {
        if (sync.mode === 'incremental' && sync.cursor_field !== null && run.cursor_after !== null) {
          await sql`
            update public.inflow_syncs set cursor_value = ${maxCursor(sync.cursor_value, run.cursor_after)}
            where workspace_id = ${ws}::uuid and id = ${syncId}::uuid`.execute(tx);
        }
        if (sync.mode === 'full' && (sync.on_delete === 'mark' || sync.on_delete === 'delete') && (await this.#allPagesCommitted(tx, ws, runId))) {
          Object.assign(counts, await this.#applyDeletePolicy(tx, ws, syncId, runId, sync.table_id, sync.on_delete));
        }
      }
    }

    await sql`
      update public.inflow_runs set status = ${status}, finished_at = now(), last_progress_at = now()
      where workspace_id = ${ws}::uuid and id = ${runId}::uuid`.execute(tx);
    await ensureNextRun(tx, ws, syncId);
    await this.alerts.runEnded(tx, ws, runId, status, counts);
    return { status, ...counts };
  }

  /**
   * (CE-M6) What a real run would do under the sync's `on_delete` policy to the rows the file does not bring: the same rule as
   * `#applyDeletePolicy` (full mode, all pages committed, live rows the sync owns), counted instead of applied. Null when the
   * policy would not apply (so the approver is not told a number that would not happen).
   */
  async #wouldRemove(tx: Transaction<DB>, ws: string, syncId: string, runId: string): Promise<{ archive: number | null; delete: number | null }> {
    const none = { archive: null, delete: null };
    const sync = (
      await sql<{ table_id: string; mode: string; on_delete: string; upsert_key_column_id: string | null }>`
        select table_id::text as table_id, mode, on_delete, upsert_key_column_id::text as upsert_key_column_id from public.inflow_syncs
        where workspace_id = ${ws}::uuid and id = ${syncId}::uuid`.execute(tx)
    ).rows[0];
    if (!sync || sync.mode !== 'full' || (sync.on_delete !== 'mark' && sync.on_delete !== 'delete') || sync.upsert_key_column_id === null) return none;
    if (!(await this.#allPagesCommitted(tx, ws, runId))) return none;
    let table: TableMeta;
    try {
      table = await this.catalog.load(tx, sync.table_id, { workspaceId: ws });
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'not_found') return none;
      throw e;
    }
    const keyCol = [...table.columnsByKey.values()].find((c) => c.id === sync.upsert_key_column_id);
    if (!keyCol || table.table.archivedAt !== null || uniqueModeOf(keyCol.type) === null) return none;
    const n = Number((await dryRunMissingCountQuery(table, keyCol, ws, syncId, runId).execute(tx)).rows[0]!.n);
    return sync.on_delete === 'mark' ? { archive: n, delete: null } : { archive: null, delete: n };
  }

  /** A run whose ledger still has a page that never committed is not known to be complete: it deletes nothing. */
  async #allPagesCommitted(tx: Transaction<DB>, ws: string, runId: string): Promise<boolean> {
    const r = await sql<{ n: string }>`
      select count(*) n from public.inflow_run_pages where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and status is distinct from 'committed'`.execute(tx);
    return Number(r.rows[0]!.n) === 0;
  }

  /**
   * Full mode, after a clean run: the rows this sync owns (`_source_id`) that the run did not see
   * (`_last_seen_sync_run` distinct from it) are archived (`mark`, A's `RowWriter.setArchived`, origin `inflow`, so the
   * rows raise `row.archived` for others and nothing re-triggers Inflow) or hard-deleted (`delete`). Both apply to
   * live rows only (`archived_at is null`): a row a user archived stays as it is. `delete` archives the batch first, so
   * the rows leave the UI at once, then enqueues `purge_rows` for the same ids on `wb_maintenance` (A's consumer deletes them after this commit).
   * KNOWN LIMITATION: `purge_rows` has no archived-only guard (track A), so a row the source brings back before the purge
   * runs is restored by the next run and then purged anyway. Open decision for the owner; behaviour unchanged here.
   * Counts: `archived` = rows archived by `mark`; `deleted` = rows enqueued for purge by `delete`. Rows are taken 1,000 at a time by id.
   */
  async #applyDeletePolicy(tx: Transaction<DB>, ws: string, syncId: string, runId: string, tableId: string, policy: 'mark' | 'delete'): Promise<{ archived: number; deleted: number }> {
    let table: TableMeta;
    try {
      table = await this.catalog.load(tx, tableId, { workspaceId: ws });
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'not_found') return { archived: 0, deleted: 0 };
      throw e;
    }
    if (table.table.archivedAt !== null) {
      logger.warn({ workspace_id: ws, run_id: runId, table_id: tableId }, 'the target table is archived: the on_delete policy was not applied');
      return { archived: 0, deleted: 0 };
    }
    const actor: Actor = { kind: 'inflow', userId: null, syncId, roles: [], attributes: {} };
    let archived = 0;
    let deleted = 0;
    let after: string | null = null;
    for (let batch = 0; ; batch++) {
      const ref = tableRef(table);
      const ids: string[] = (
        await sql<{ id: string }>`
          select id::text as id from ${ref.rel}
          where ${ref.guard} and _source_id = ${syncId}::uuid and _last_seen_sync_run is distinct from ${runId}::uuid
            and archived_at is null
            ${after === null ? sql`` : sql`and id > ${after}::uuid`}
          order by id limit ${DELETE_BATCH}`.execute(tx)
      ).rows.map((r) => r.id);
      if (ids.length === 0) break;
      after = ids[ids.length - 1]!;
      const rows = await this.writer.setArchived(tx, table, ids, true, 'inflow', actor, { syncRunId: runId });
      if (policy === 'mark') {
        archived += rows.length;
      } else {
        await this.maintenance.enqueue(tx, {
          workspaceId: ws,
          kind: 'purge_rows',
          jobId: uuidv7(),
          idempotencyKey: `inflow.purge_rows:${runId}:${batch}`,
          depth: 0,
          rootRunId: null,
          payload: { tableId, rowIds: ids },
        });
        deleted += ids.length;
      }
      if (ids.length < DELETE_BATCH) break;
    }
    return { archived, deleted };
  }

  /** A finish message that dies (it never should: it only updates a few rows) fails the run rather than leaving it running. */
  async onDead(msg: { workspaceId: string; payload: unknown }, error: string, ctx: JobContext): Promise<void> {
    await failRunOfDeadMessage(this.alerts, msg, error, ctx);
  }
}
