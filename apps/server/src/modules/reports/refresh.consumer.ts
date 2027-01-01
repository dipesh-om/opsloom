import { Inject, Injectable, Logger } from '@nestjs/common';
import { isUuid, type QueueMessage, USER_SCHEDULE_TZ } from '@wb/types';
import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { nextRunAt } from '../inflow/syncs/schedule';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import type { FinishRetry } from '../jobs/finish-retry';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../jobs/three-phase';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { lockReportRow, requeueIfStale } from './report-rebuild';
import { withRole } from '../tables/ddl/ddl-executor';
import { writeAuditEntry } from '../workspace/audit.service';
import { BUILD_PERFORM_TIMEOUT_SECONDS } from './build.consumer';
import { ReportBuilder, type RefreshInput, type RefreshResult, SYSTEM_ACTOR } from './report-builder';
import type { ResolvedDefinition } from './definition';

/** A refresh that finds the workspace's report lock taken tries again after this many seconds (§7.5 step 2). */
const BUSY_RETRY_SECONDS = 30;
/** After this many failures in a row the report is `failed`, its schedule stops and the managers are told (§7.5 step 7). */
export const MAX_FAILURES_IN_ROW = 3;

interface Payload {
  reportId: string;
  refreshId: string;
}

interface Prepared extends PreparedBase {
  input: RefreshInput;
}

function payloadOf(msg: QueueMessage): Payload {
  const p = msg.payload as Partial<Payload> | null;
  if (!p || !isUuid(p.reportId ?? '') || !isUuid(p.refreshId ?? '')) throw new PlatformError('internal', `${msg.kind}: malformed payload`);
  return { reportId: (p.reportId as string).toLowerCase(), refreshId: (p.refreshId as string).toLowerCase() };
}

export { nextRefreshAt } from './report-schedule';
import { nextRefreshAt } from './report-schedule';

/**
 * `refresh_report` on `wb_maintenance` (spec §7.5), N's three-phase handler: `prepare` (transaction: lock the report and its refresh,
 * skip it when the report is deleted, never built or rebuilt since queueing, mark it running, compile from the LIVE definition and
 * re-check the owner's access) -> `perform` (no transaction: `ReportBuilder.refresh`) -> `finish` (transaction: record the outcome,
 * count failures, set the next schedule).
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: ['refresh_report'], perWorkspaceConcurrency: 1, performTimeoutSeconds: BUILD_PERFORM_TIMEOUT_SECONDS })
export class ReportRefreshConsumer implements QueueHandler<Prepared, RefreshResult> {
  readonly #logger = new Logger('ReportRefresh');

  constructor(
    private readonly builder: ReportBuilder,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
  ) {}

  async prepare(tx: Transaction<DB>, msg: QueueMessage, _ctx: JobContext): Promise<Prepared | null> {
    const { reportId, refreshId } = payloadOf(msg);
    const ws = msg.workspaceId;
    const loaded = await withRole(tx, 'wb_app', async () => {
      const row = (
        await sql<{ key: string; live_definition: unknown; source_table_ids: string[]; created_by: string | null; rebuilt: boolean }>`
          select r.key, r.live_definition, r.source_table_ids, r.created_by,
                 exists (select 1 from public.report_refreshes b
                          where b.workspace_id = r.workspace_id and b.report_id = r.id and b.trigger = 'build' and b.status = 'succeeded'
                            and b.finished_at > f.created_at) as rebuilt
            from public.reports r
            join public.report_refreshes f on f.workspace_id = r.workspace_id and f.report_id = r.id and f.id = ${refreshId}::uuid
           where r.workspace_id = ${ws}::uuid and r.id = ${reportId}::uuid and r.deleted_at is null and f.status in ('queued', 'running')
             for update of r, f`.execute(tx)
      ).rows[0];
      if (!row) return null; // deleted (the delete cancelled the refresh) or already finished
      if (row.live_definition === null || row.rebuilt) {
        const code = row.live_definition === null ? 'not_built' : 'rebuilt';
        await sql`
          update public.report_refreshes set status = 'skipped', finished_at = now(), error = ${JSON.stringify({ code, message: code === 'rebuilt' ? 'the report was rebuilt since this refresh was queued' : 'the report has no live data to refresh' })}::jsonb
           where workspace_id = ${ws}::uuid and id = ${refreshId}::uuid`.execute(tx);
        await this.#reschedule(tx, ws, reportId);
        return null;
      }
      await sql`update public.report_refreshes set status = 'running', started_at = now()
                 where workspace_id = ${ws}::uuid and id = ${refreshId}::uuid`.execute(tx);
      return row;
    });
    if (!loaded) return null;
    try {
      // the objects were built from live_definition; the draft may have moved on. The owner's access is judged again on every refresh.
      const { compiled, schema } = await this.builder.compile(tx, ws, { id: reportId, definition: loaded.live_definition as ResolvedDefinition as never, source_table_ids: loaded.source_table_ids }, loaded.created_by);
      return {
        requestHash: createHash('sha256').update(refreshId).digest('hex'),
        idempotent: true, // a refresh can be run again safely
        input: { workspaceId: ws, reportId, key: loaded.key, schema, compiled },
      };
    } catch (e) {
      const code = e instanceof PlatformError ? e.code : 'refresh_failed';
      await this.#fail(tx, ws, reportId, refreshId, { code, message: (e as Error).message.slice(0, 500) });
      return null;
    }
  }

  perform(prepared: Prepared, ctx: PerformContext): Promise<RefreshResult> {
    return this.builder.refresh(prepared.input, ctx.signal);
  }

  async finish(tx: Transaction<DB>, result: RefreshResult | Reconcile, msg: QueueMessage, _ctx: JobContext): Promise<{ ok: true } | FinishRetry> {
    if (isReconcile(result)) return { retryInSeconds: 1 }; // the next delivery prepares and refreshes again
    const { reportId, refreshId } = payloadOf(msg);
    const ws = msg.workspaceId;
    if (result.status === 'busy') {
      // waiting for the workspace's report lock: queued again (prepare marks it running), re-sent in 30 s
      await withRole(tx, 'wb_app', async () => {
        await sql`update public.report_refreshes set status = 'queued', started_at = null
                   where workspace_id = ${ws}::uuid and id = ${refreshId}::uuid and report_id = ${reportId}::uuid and status = 'running'`.execute(tx);
      });
      return { retryInSeconds: BUSY_RETRY_SECONDS };
    }
    if (result.status === 'failed') {
      await this.#fail(tx, ws, reportId, refreshId, { code: result.code, message: result.message });
      return { ok: true };
    }
    await withRole(tx, 'wb_app', async () => {
      await lockReportRow(tx, ws, reportId); // report row first, then the refresh row (see lockReportRow)
      const r = await sql`
        update public.report_refreshes set status = 'succeeded', finished_at = now(), rows = ${result.rows}, ms = ${result.ms}, error = null
         where workspace_id = ${ws}::uuid and id = ${refreshId}::uuid and report_id = ${reportId}::uuid and status in ('queued', 'running')`.execute(tx);
      if (!r.numAffectedRows || r.numAffectedRows === 0n) return; // reaped or cancelled meanwhile: write nothing more
      await sql`
        update public.reports set status = 'ready', last_refresh_at = now(), last_refresh_rows = ${result.rows}, last_refresh_ms = ${result.ms}, failures_in_row = 0
         where workspace_id = ${ws}::uuid and id = ${reportId}::uuid and deleted_at is null`.execute(tx);
      await this.#reschedule(tx, ws, reportId);
    });
    await requeueIfStale(tx, this.jobs, ws, reportId); // a refresh never recompiles: queue the build an override or floor change was waiting for
    return { ok: true };
  }

  /**
   * Marks the refresh failed with its code and counts the failure; the last good data stays. Only while the refresh is still queued or
   * running (a reaped or cancelled one writes nothing). The third failure in a row sets the report `failed`, stops the schedule
   * (`next_refresh_at` null) and tells the managers.
   */
  async #fail(tx: Transaction<DB>, ws: string, reportId: string, refreshId: string, error: { code: string; message: string }): Promise<void> {
    await withRole(tx, 'wb_app', async () => {
      await lockReportRow(tx, ws, reportId);
      const f = await sql<{ trigger: string }>`
        update public.report_refreshes set status = 'failed', finished_at = now(), error = ${JSON.stringify(error)}::jsonb
         where workspace_id = ${ws}::uuid and id = ${refreshId}::uuid and report_id = ${reportId}::uuid and status in ('queued', 'running')
        returning trigger`.execute(tx);
      if (f.rows.length === 0) return;
      const rep = (
        await sql<{ failures_in_row: number; name: string; key: string }>`
          update public.reports set failures_in_row = failures_in_row + 1,
                 dirty_since = case when trg.t = 'change' and failures_in_row + 1 < ${MAX_FAILURES_IN_ROW} then coalesce(dirty_since, now()) else dirty_since end
            from (select ${f.rows[0].trigger}::text as t) trg
           where workspace_id = ${ws}::uuid and id = ${reportId}::uuid and deleted_at is null
          returning failures_in_row, name, key`.execute(tx)
      ).rows[0];
      if (!rep) return;
      if (rep.failures_in_row >= MAX_FAILURES_IN_ROW) {
        await sql`update public.reports set status = 'failed', next_refresh_at = null, dirty_since = null
                   where workspace_id = ${ws}::uuid and id = ${reportId}::uuid`.execute(tx);
        await this.#notifyManagers(tx, ws, reportId, rep.name, rep.key, error.code);
      } else {
        await this.#reschedule(tx, ws, reportId);
      }
    });
  }

  /** `next_refresh_at` from the stored schedule, for a report that is still `ready`: the scan nulled it when it queued this refresh. */
  async #reschedule(tx: Transaction<DB>, ws: string, reportId: string): Promise<void> {
    const r = (
      await sql<{ schedule_cron: string | null; status: string }>`
        select schedule_cron, status from public.reports where workspace_id = ${ws}::uuid and id = ${reportId}::uuid and deleted_at is null for update`.execute(tx)
    ).rows[0];
    if (!r) return;
    const next = r.status === 'failed' ? null : nextRefreshAt(r.schedule_cron, new Date());
    await sql`update public.reports set next_refresh_at = ${next ? next.toISOString() : null}::timestamptz
               where workspace_id = ${ws}::uuid and id = ${reportId}::uuid`.execute(tx);
  }

  /**
   * An audit entry, and an in-app notification (kind `activity`: the notification kinds are a closed list in 0004) to every active
   * member who holds `manage_reports`, the same recipients rule Inflow's alerts use. A holder who already has this report's alert is skipped.
   */
  async #notifyManagers(tx: Transaction<DB>, ws: string, reportId: string, name: string, key: string, code: string): Promise<void> {
    await writeAuditEntry(tx, { workspaceId: ws, actor: SYSTEM_ACTOR, requestId: `report-refresh:${reportId}` }, { action: 'report.refresh_failed', targetType: 'report', targetId: reportId, data: { key, code, failures: MAX_FAILURES_IN_ROW } });
    const link = `/w/${ws}/reports/${reportId}`;
    const rows = await sql`
      insert into public.notifications (workspace_id, user_id, kind, title, body, link)
      select ${ws}::uuid, m.user_id, 'activity', ${`Report "${name}" stopped refreshing`},
             ${`The last ${MAX_FAILURES_IN_ROW} refreshes failed (${code}) and the schedule is stopped. The report keeps its last good data. Fix the cause and refresh it to resume.`}, ${link}
        from public.workspace_members m
       where m.workspace_id = ${ws}::uuid and m.status = 'active'
         and (m.role in ('owner', 'admin')
              or exists (select 1 from public.workspace_roles r
                          where r.workspace_id = m.workspace_id and r.key = any (array[m.role] || m.role_keys) and 'manage_reports' = any (r.permissions)))
         and not exists (select 1 from public.notifications n where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.kind = 'activity' and n.link = ${link} and n.created_at > now() - interval '1 hour')
      returning 1`.execute(tx);
    this.#logger.warn(`report ${key} stopped after ${MAX_FAILURES_IN_ROW} failed refreshes (${code}); ${rows.rows.length} manager(s) notified`);
  }
}
