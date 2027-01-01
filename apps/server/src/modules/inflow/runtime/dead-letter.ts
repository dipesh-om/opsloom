import { z } from 'zod';
import type { JobContext } from '../../jobs/consumer.decorator';
import type { InflowAlerts } from './alerts';

const RunPayloadSchema = z.object({ runId: z.guid() });

/**
 * `onDead` of every `inflow_jobs` consumer (page, finish, CSV chunk): N has already put the message on `inflow_dlq`
 * (`DeadLetter`, with `attempts` and the scrubbed last error) and calls this inside the finishing transaction, so
 * the run's failure, the `inflow.run.failed` event, the alert and the sync's `next_run_at` (`failRun` calls
 * `ensureNextRun`) commit or roll back together with the DLQ row. Idempotent: a run that is already over is left alone
 * (`onDead` may run twice, see 03 Track N follow-ups). A payload without a run id has nothing to fail.
 */
export async function failRunOfDeadMessage(alerts: InflowAlerts, msg: { workspaceId: string; payload: unknown }, error: string, ctx: JobContext): Promise<void> {
  const p = RunPayloadSchema.safeParse(msg.payload);
  if (!p.success) return;
  await alerts.failRun(ctx.tx, p.data.runId, `dead_letter: ${error}`);
}
