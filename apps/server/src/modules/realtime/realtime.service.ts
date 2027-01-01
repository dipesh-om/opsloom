import { Injectable, Logger, Optional } from '@nestjs/common';
import { type RowChangeOp, realtimeTopics } from '@wb/types';
import { tryGetRequestContext } from '../../common/request-context';
import type { JobNotifier } from '../jobs/jobs.runner';
import { RealtimeAccess } from './realtime.access';
import { RealtimeGateway } from './realtime.gateway';

/** Realtime broadcast events (02 §7). */
type RealtimeEvent = 'row_changed' | 'notification' | 'run_changed' | 'job_changed' | 'inflow_run_changed';

/**
 * Id-only pushes to the topic's socket.io room (02 §3, §7; supabase reduction §10): `io.to(topic).emit(event, payload)`
 * on the gateway, whose Redis adapter fans out to every process. Callers invoke these **after** their own transaction
 * commits. A failed broadcast is logged (`warn`, with `workspace_id`) and swallowed: it never fails the caller.
 *
 * Payloads carry ids only; clients refetch through the API. (Rev 7 H3, Task 13h) every payload also carries `lsn`:
 * each method gains a trailing optional `lsn` (the caller's `DbService.lastCommitLsn()`, or `null` when it has
 * none) and passes it to `#send`, the single place that builds the payload.
 *
 * Also the jobs runner's `JOB_NOTIFIER` (bound in RealtimeModule): `notifyJob` after every ledger change.
 */
@Injectable()
export class RealtimeService implements JobNotifier {
  readonly #logger = new Logger(RealtimeService.name);

  constructor(
    @Optional() private readonly gateway?: RealtimeGateway,
    @Optional() private readonly access?: RealtimeAccess,
  ) {}

  notifyRowChanged(ws: string, tableId: string, rowId: string, op: RowChangeOp, lsn: string | null = null): Promise<void> {
    return this.#send(ws, realtimeTopics.table(ws, tableId), 'row_changed', { table_id: tableId, row_id: rowId, op, lsn });
  }

  /** Defense in depth (the old SQL send path refused it): a notification goes only to an active member of `ws`. */
  async notifyUser(ws: string, userId: string, notificationId: string, lsn: string | null = null): Promise<void> {
    if (this.access) {
      let member = false;
      try {
        member = await this.access.isActiveMember(ws, userId);
      } catch (err) {
        this.#logger.warn({ workspace_id: ws, err: err instanceof Error ? err.message : String(err) }, 'realtime membership check failed');
      }
      if (!member) {
        this.#logger.warn({ workspace_id: ws, event: 'notification', topic: realtimeTopics.user(userId) }, 'realtime notification skipped: not an active member');
        return;
      }
    }
    return this.#send(ws, realtimeTopics.user(userId), 'notification', { id: notificationId, lsn });
  }

  notifyRun(ws: string, runId: string, lsn: string | null = null): Promise<void> {
    return this.#send(ws, realtimeTopics.runs(ws), 'run_changed', { run_id: runId, lsn });
  }

  notifyJob(ws: string, jobId: string, lsn: string | null = null): Promise<void> {
    return this.#send(ws, realtimeTopics.runs(ws), 'job_changed', { job_id: jobId, lsn });
  }

  notifyInflowRun(ws: string, runId: string, lsn: string | null = null): Promise<void> {
    return this.#send(ws, realtimeTopics.inflow(ws), 'inflow_run_changed', { run_id: runId, lsn });
  }

  async #send(ws: string, topic: string, event: RealtimeEvent, payload: Record<string, string | null>): Promise<void> {
    const requestId = tryGetRequestContext()?.requestId ?? 'realtime';
    try {
      if (!this.gateway?.server) throw new Error('realtime gateway is not initialised');
      this.gateway.server.to(topic).emit(event, { ...payload, topic });
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown };
      this.#logger.warn(
        {
          workspace_id: ws,
          event,
          topic,
          request_id: requestId,
          code: typeof e?.code === 'string' ? e.code : undefined,
          err: typeof e?.message === 'string' ? e.message : String(err),
        },
        'realtime broadcast failed',
      );
    }
  }
}
