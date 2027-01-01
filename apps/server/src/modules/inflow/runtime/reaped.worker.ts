import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { InflowAlerts } from './alerts';
import { dropDryRunKeys, ensureNextRun } from './errors';

/**
 * The `inflow.reaped {syncId, runId}` worker (`inflow_jobs`, single-phase; Rev 7 H9). `private.reap_stale_inflow_runs()`
 * already failed the run (`error` starts `stale_run`) and enqueued this. Here, in one transaction: lock the run; unless it
 * is `failed` with a `stale_run` error, ack and do nothing; else the `inflow.run.failed` event, the alert and the realtime
 * nudge (`InflowAlerts.runEnded`, idempotent per run), and a scheduled sync's `next_run_at` (`ensureNextRun`: only when
 * it is null, so a redelivery never moves it). Late `inflow.page` / `inflow.finish` messages of the run are acked by their status checks.
 */
@Injectable()
@QueueConsumer('inflow_jobs', { kinds: ['inflow.reaped'] })
export class InflowReapedWorker implements QueueHandler {
  constructor(private readonly alerts: InflowAlerts) {}

  async handle(msg: { workspaceId: string; payload: unknown }, ctx: JobContext): Promise<unknown> {
    const { syncId, runId } = (msg.payload ?? {}) as { syncId?: string; runId?: string };
    if (typeof syncId !== 'string' || typeof runId !== 'string') throw new PlatformError('validation_failed', 'Invalid inflow.reaped payload');
    const ws = msg.workspaceId;
    const tx = ctx.tx;
    const run = (
      await sql<{ status: string; error: string | null }>`
        select status, error from public.inflow_runs
        where workspace_id = ${ws}::uuid and id = ${runId}::uuid and sync_id = ${syncId}::uuid for update`.execute(tx)
    ).rows[0];
    if (!run || run.status !== 'failed' || !(run.error ?? '').startsWith('stale_run')) return { ignored: true };
    await dropDryRunKeys(tx, ws, runId); // a reaped dry run leaves no scratch keys
    await ensureNextRun(tx, ws, syncId);
    await this.alerts.runEnded(tx, ws, runId, 'failed', {});
    return { reaped: true };
  }
}
