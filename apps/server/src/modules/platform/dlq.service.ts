import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type DeadLetterActionRequest, type Page, type PlatformDeadLetterDTO, type QueueName, type QueueStatsDTO, type QueueWorkspaceDepthDTO, QueueMessageSchema } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import { adoptTrace } from '../../db/trace-binding';
import { linkStep } from '../../db/trace-links';
import { EngineService } from '../engine/engine.service';
import { JobsService } from '../jobs/jobs.service';
import { PlatformAuditService } from './platform-audit.service';
import type { PlatformContext } from './platform-context';
import { type DlqName, PLATFORM_QUEUES, type PlatformQueues } from './platform-queues';
import { z } from 'zod';

const guid = z.guid();

/**
 * Queues and dead letters (D5), over the `PlatformQueues` port only. There is no `DeadLetterService` on this branch: replay of
 * a listener dead letter follows 03 (Track N 13f). Both actions run in one platform worker transaction for the dead letter's own
 * workspace (the id comes from the message itself, never from the caller), so the effect and both audit rows commit together.
 */
@Injectable()
export class PlatformDlqService {
  constructor(
    private readonly db: DbService,
    private readonly jobs: JobsService,
    private readonly engine: EngineService,
    private readonly audit: PlatformAuditService,
    @Inject(PLATFORM_QUEUES) private readonly queues: PlatformQueues,
  ) {}

  stats(ctx: PlatformContext): Promise<QueueStatsDTO[]> {
    return this.queues.stats(ctx);
  }

  workspaceDepths(ctx: PlatformContext, queue: QueueName, limit: number): Promise<QueueWorkspaceDepthDTO[]> {
    return this.queues.workspaceDepths(ctx, queue, limit);
  }

  list(ctx: PlatformContext, queue: DlqName, q: { workspace?: string; before?: string; limit?: number }): Promise<Page<PlatformDeadLetterDTO>> {
    if (q.workspace !== undefined && !guid.safeParse(q.workspace).success) throw new PlatformError('validation_failed', 'workspace must be a uuid');
    return this.queues.deadLetters(ctx, queue, { workspace: q.workspace, before: q.before, limit: q.limit ?? 50 });
  }

  /**
   * A ledger job (the message names a `jobs` row) goes through the ledger's retry; anything else is re-sent as it was, after
   * its listener's `event_deliveries` row (when it names a subscriber) is reset to pending with no attempts. The re-send is
   * `JobsService.enqueue` for the message's own workspace. The DLQ message is then archived.
   */
  async replay(ctx: PlatformContext, queue: DlqName, msgId: string, body: DeadLetterActionRequest): Promise<void> {
    const ws = await this.#workspaceOf(ctx, queue, msgId);
    let retriedJob: string | null = null;
    await this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      const dead = await this.queues.takeDeadLetter(tx, queue, msgId);
      if (!dead || dead.workspaceId !== ws) throw new PlatformError('not_found', 'Dead letter not found');
      // the status may have changed since the read: lock the workspace row for share and look again
      const st = await sql<{ status: string }>`select status from public.workspaces where id = ${ws}::uuid for share`.execute(tx);
      if (st.rows[0]?.status !== 'active') throw new PlatformError('job_not_retryable', 'The workspace is not active; replay after it is resumed');
      const parsed = QueueMessageSchema.safeParse(dead.message);
      if (!parsed.success) throw new PlatformError('validation_failed', 'The dead letter is not a replayable queue message');
      const msg = parsed.data;
      const isLedgerJob =
        guid.safeParse(msg.jobId).success &&
        (await sql<{ ok: boolean }>`select exists (select 1 from public.jobs where workspace_id = ${ws}::uuid and id = ${msg.jobId}::uuid) as ok`.execute(tx)).rows[0].ok;
      // a replay keeps the job's own trace (jobs.trace_id, else the envelope's) and adds one edge for the replay itself
      const jobTrace = isLedgerJob
        ? (await sql<{ trace_id: string | null }>`select trace_id from public.jobs where workspace_id = ${ws}::uuid and id = ${msg.jobId}::uuid`.execute(tx)).rows[0]?.trace_id
        : null;
      const traceId = jobTrace ?? msg.traceId;
      if (traceId && isLedgerJob) {
        await adoptTrace(tx, { traceId, causedBy: null });
        // the replay is an action of its own: a fresh id, so it is a separate edge from the job's original root edge
        await linkStep(tx, ws, { kind: 'job', id: msg.jobId }, 'replay', { kind: 'action', id: randomUUID() });
      }
      if (isLedgerJob) {
        await this.engine.retryJobInTx(tx, ws, msg.jobId);
        retriedJob = msg.jobId;
      } else {
        // housekeeping scrubbed the payload of a dead letter older than 90 days and marked it: nothing is left to send
        if ((dead.message as { payloadExpired?: unknown } | null)?.payloadExpired === true) {
          throw new PlatformError('payload_expired', 'The dead letter payload has expired and can no longer be replayed');
        }
        if (dead.subscriber !== null) {
          await sql`
            update public.event_deliveries set status = 'pending', attempts = 0, last_error = null
            where workspace_id = ${ws}::uuid and idempotency_key = ${msg.idempotencyKey} and subscriber = ${dead.subscriber}`.execute(tx);
        }
        await this.jobs.enqueue(tx, { ...msg, workspaceId: ws });
      }
      await this.queues.archive(tx, queue, msgId, 'replayed');
      await this.audit.writeBoth(tx, ctx, ws, {
        action: 'platform.dlq.replay',
        targetType: 'dead_letter',
        targetId: msgId,
        reason: body.reason,
        data: { queue, msgId, kind: msg.kind, subscriber: dead.subscriber, ...(retriedJob ? { jobId: retriedJob } : {}) },
      });
    });
    if (retriedJob) await this.engine.notifyJobRetried(ws, retriedJob);
  }

  /** Archives the dead letter; works for any workspace status (an admin may clear a suspended workspace's dead letters). */
  async discard(ctx: PlatformContext, queue: DlqName, msgId: string, body: DeadLetterActionRequest): Promise<void> {
    const ws = await this.#workspaceOf(ctx, queue, msgId);
    await this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      const dead = await this.queues.takeDeadLetter(tx, queue, msgId);
      if (!dead || dead.workspaceId !== ws || !(await this.queues.archive(tx, queue, msgId, 'discarded'))) throw new PlatformError('not_found', 'Dead letter not found');
      const kind = (dead.message as { kind?: unknown } | null)?.kind;
      await this.audit.writeBoth(tx, ctx, ws, {
        action: 'platform.dlq.discard',
        targetType: 'dead_letter',
        targetId: msgId,
        reason: body.reason,
        data: { queue, msgId, kind: typeof kind === 'string' ? kind : null, subscriber: dead.subscriber },
      });
    });
  }

  async #workspaceOf(ctx: PlatformContext, queue: DlqName, msgId: string): Promise<string> {
    const dead = await this.queues.readDeadLetter(ctx, queue, msgId);
    if (!dead) throw new PlatformError('not_found', 'Dead letter not found');
    return dead.workspaceId;
  }
}
