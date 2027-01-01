import { Inject, Injectable } from '@nestjs/common';
import { isUuid, type QueueMessage } from '@wb/types';
import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import type { FinishRetry } from '../jobs/finish-retry';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../jobs/three-phase';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { lockReportRow, requeueIfStale } from './report-rebuild';
import { withRole } from '../tables/ddl/ddl-executor';
import { ReportBuilder, type BuildInput, type BuildResult } from './report-builder';

/** A build that finds the workspace's report lock taken tries again after this many seconds (§7.5 step 2). */
const BUSY_RETRY_SECONDS = 30;

interface Payload {
  reportId: string;
  refreshId: string;
}

interface Prepared extends PreparedBase {
  input: BuildInput;
}

function payloadOf(msg: QueueMessage): Payload {
  const p = msg.payload as Partial<Payload> | null;
  if (!p || !isUuid(p.reportId ?? '') || !isUuid(p.refreshId ?? '')) throw new PlatformError('internal', `${msg.kind}: malformed payload`);
  return { reportId: (p.reportId as string).toLowerCase(), refreshId: (p.refreshId as string).toLowerCase() };
}

/**
 * Marks a refresh failed and counts the failure on the report, only while the refresh is still queued or running: a build or
 * refresh that finishes after the reaper (`wb_housekeeping`) already failed it, or after a delete cancelled it, writes nothing.
 * A report that never built goes to `failed`; one that has live data keeps serving it and stays `ready`.
 */
async function recordRefreshFailure(tx: Transaction<DB>, ws: string, reportId: string, refreshId: string, error: { code: string; message: string }): Promise<boolean> {
  return withRole(tx, 'wb_app', async () => {
    await lockReportRow(tx, ws, reportId); // report row first, then the refresh row (see lockReportRow)
    const r = await sql`
      update public.report_refreshes set status = 'failed', finished_at = now(), error = ${JSON.stringify(error)}::jsonb
       where workspace_id = ${ws}::uuid and id = ${refreshId}::uuid and report_id = ${reportId}::uuid and status in ('queued', 'running')`.execute(tx);
    if (!r.numAffectedRows || r.numAffectedRows === 0n) return false;
    await sql`
      update public.reports
         set failures_in_row = failures_in_row + 1,
             status = case when live_definition is null then 'failed' else status end
       where workspace_id = ${ws}::uuid and id = ${reportId}::uuid and deleted_at is null`.execute(tx);
    return true;
  });
}

/**
 * `build_report` on `wb_maintenance` (spec §7.2), N's three-phase handler: `prepare` (transaction: lock the report and its
 * refresh, mark the refresh running, compile) -> `perform` (NO transaction: `ReportBuilder.build`, which opens its own
 * `withDdl` and report sessions) -> `finish` (transaction: record a failure, or ask for a retry when the workspace is busy).
 * The swap writes the success itself, in its own transaction. Idempotent: every attempt starts by dropping the build-time view.
 */
/** The report session's statement_timeout is 600 s; the perform deadline leaves a minute for the swap. */
export const BUILD_PERFORM_TIMEOUT_SECONDS = 660;

@Injectable()
@QueueConsumer('wb_maintenance', { kinds: ['build_report'], perWorkspaceConcurrency: 1, performTimeoutSeconds: BUILD_PERFORM_TIMEOUT_SECONDS })
export class ReportBuildConsumer implements QueueHandler<Prepared, BuildResult> {
  constructor(
    private readonly builder: ReportBuilder,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
  ) {}

  async prepare(tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext): Promise<Prepared | null> {
    const { reportId, refreshId } = payloadOf(msg);
    const ws = msg.workspaceId;
    const loaded = await withRole(tx, 'wb_app', async () => {
      const row = (
        await sql<{ key: string; definition: unknown; source_table_ids: string[]; requested_by: string | null; created_by: string | null }>`
          select r.key, r.definition, r.source_table_ids, r.created_by, f.requested_by
            from public.reports r
            join public.report_refreshes f on f.workspace_id = r.workspace_id and f.report_id = r.id and f.id = ${refreshId}::uuid
           where r.workspace_id = ${ws}::uuid and r.id = ${reportId}::uuid and r.deleted_at is null and f.status in ('queued', 'running')
             for update of r, f`.execute(tx)
      ).rows[0];
      if (row) {
        await sql`update public.report_refreshes set status = 'running', started_at = coalesce(started_at, now())
                   where workspace_id = ${ws}::uuid and id = ${refreshId}::uuid`.execute(tx);
      }
      return row;
    });
    if (!loaded) return null; // deleted, cancelled or already finished: nothing to build
    try {
      const { compiled, schema, definition } = await this.builder.compile(tx, ws, { id: reportId, definition: loaded.definition as never, source_table_ids: loaded.source_table_ids }, loaded.created_by);
      return {
        requestHash: createHash('sha256').update(refreshId).digest('hex'), // a build is idempotent per refresh: a redelivery after a definition change rebuilds the same refresh
        idempotent: true,
        input: { workspaceId: ws, reportId, refreshId, key: loaded.key, schema, definition, compiled, requestId: ctx.requestId, requestedBy: loaded.requested_by },
      };
    } catch (e) {
      // a definition that no longer compiles (a table or column was deleted) is a failed build, not a retry
      const code = e instanceof PlatformError ? e.code : 'build_failed';
      await recordRefreshFailure(tx, ws, reportId, refreshId, { code, message: (e as Error).message.slice(0, 500) });
      return null;
    }
  }

  perform(prepared: Prepared, ctx: PerformContext): Promise<BuildResult> {
    return this.builder.build(prepared.input, ctx.signal);
  }

  async finish(tx: Transaction<DB>, result: BuildResult | Reconcile, msg: QueueMessage, _ctx: JobContext): Promise<{ ok: true } | FinishRetry> {
    if (isReconcile(result)) return { retryInSeconds: 1 }; // the next delivery prepares and builds again
    if (result.status === 'busy') {
      const { reportId, refreshId } = payloadOf(msg);
      // waiting for the workspace's report lock: back to queued, so it is not a running refresh nobody works on (prepare marks it running again)
      await withRole(tx, 'wb_app', async () => {
        await sql`update public.report_refreshes set status = 'queued'
                   where workspace_id = ${msg.workspaceId}::uuid and id = ${refreshId}::uuid and report_id = ${reportId}::uuid and status = 'running'`.execute(tx);
      });
      return { retryInSeconds: BUSY_RETRY_SECONDS };
    }
    if (result.status === 'failed') {
      const { reportId, refreshId } = payloadOf(msg);
      const recorded = await recordRefreshFailure(tx, msg.workspaceId, reportId, refreshId, { code: result.code, message: result.message });
      if (recorded) await requeueIfStale(tx, this.jobs, msg.workspaceId, reportId, true); // a stale k stays refused: retry with a backoff
    } else {
      await requeueIfStale(tx, this.jobs, msg.workspaceId, payloadOf(msg).reportId); // the k or the overridden set changed while this build ran
    }
    return { ok: true }; // built (the swap wrote it), deleted or cancelled
  }
}
