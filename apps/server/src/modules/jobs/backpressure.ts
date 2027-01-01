import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { RetryLaterError } from './retry-later.error';

/**
 * (Rev 7 H8, Rev 7b F1; Track N Task 13e) Producer backpressure. `JobsService.assertCapacity` pauses a producer while
 * its workspace's queue depth — the live (`pending` or `dispatched`) `queue_outbox` rows over every queue, an index-only
 * count on `queue_outbox_depth_idx` (spec §6.5) — is above `QUEUE_DEPTH_PAUSE`. Metrics: `wb_queue_backpressure_total{producer}` and
 * `wb_queue_paused_workspaces{queue}` (MetricsService); alert `WbQueueDepthPause` (ops/prometheus/alerts.yml).
 */

/** The pause a producer waits before retrying (`RetryLaterError.delaySeconds`). */
const QUEUE_DEPTH_PAUSE_DELAY_SECONDS = 30;

/** The workspace's live outbox depth over all queues. `tx` must see the workspace's rows (tenant wall). */
export async function sampledDepth(tx: Transaction<DB>, ws: string): Promise<number> {
  const r = await sql<{ n: string }>`
    select count(*)::text n from public.queue_outbox where workspace_id = ${ws}::uuid and state in ('pending', 'dispatched')`.execute(tx);
  return Number(r.rows[0]?.n ?? 0);
}

/** Whether `depth` pauses producers: strictly above the pause. */
export const isAbovePause = (depth: number, pause: number): boolean => depth > pause;

/** The error a paused producer throws: a capacity pause never consumes a job attempt (Task 13c). */
export function queueDepthPauseError(): RetryLaterError {
  return new RetryLaterError(QUEUE_DEPTH_PAUSE_DELAY_SECONDS, 'queue_depth_pause', { countsAsAttempt: false });
}
