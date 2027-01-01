import { Inject, Injectable } from '@nestjs/common';
import { type QueueMessage, QueueMessageSchema } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { stampTrace } from '../../db/trace-binding';
import { MetricsService } from '../health/metrics.service';
import { isAbovePause, queueDepthPauseError, sampledDepth } from './backpressure';
import { JOBS_CONFIG, type JobsConfig } from './jobs.config';
import { BullmqTransport } from './bullmq-transport';
import { routeKind } from './queues';

export interface EnqueueOptions {
  /** (tracing) send without the transaction's trace: a re-send of a job that has none must not take the requester's. */
  untraced?: boolean;
  /** Seconds until the message becomes visible (the outbox `available_at`); a non-negative integer, default 0. */
  delaySeconds?: number;
}

// `workspaceId` is cast to uuid in SQL: refuse a non-uuid here as validation_failed, not as a database cast error.
// `z.guid()`, not `z.uuid()`: the seed ids (aaaaaaaa-0000-0000-0000-…) are not RFC 9562 variants.
const EnqueueMessageSchema = QueueMessageSchema.extend({ workspaceId: z.guid() });
const DelaySchema = z.number().int().min(0).max(2_147_483_647);

/**
 * Producer side of the job framework (C1/N-5, 02 §3 Jobs). `enqueue` is a transactional outbox: the message is sent
 * through the `BullmqTransport` (`queue_outbox`) inside the caller's transaction, so it becomes visible only if that transaction commits.
 */
@Injectable()
export class JobsService {
  constructor(
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
    private readonly db: DbService,
    private readonly metrics: MetricsService,
    private readonly transport: BullmqTransport,
  ) {}

  /**
   * (Rev 7 H8, Rev 7b F1; Task 13e) Producer backpressure: throws `new RetryLaterError(30, 'queue_depth_pause',
   * {countsAsAttempt: false})` — and counts `wb_queue_backpressure_total{producer}` — while the workspace's sampled
   * depth over all queues (live outbox rows) is above `QUEUE_DEPTH_PAUSE`. Reads the sample in its
   * own short `withWorker` transaction: call it before opening the producer's write transaction (it takes no lock the
   * producer holds, and never counts the outbox). `producer` only labels the metric (default `'unknown'`). Producers: Inflow
   * pages / CSV chunks (E, `'inflow'`), bulk writes (A, `'bulk'`), fan-out (D, `'engine'`).
   */
  async assertCapacity(ws: string, opts: { producer?: string } = {}): Promise<void> {
    if (!z.guid().safeParse(ws).success) throw new PlatformError('validation_failed', 'Invalid workspace id');
    const producer = opts.producer ?? 'unknown';
    const depth = await this.db.withWorker(ws, `capacity:${producer}`, (tx) => sampledDepth(tx, ws));
    if (!isAbovePause(depth, this.config.queueDepthPause)) return;
    this.metrics.backpressure(producer);
    throw queueDepthPauseError();
  }

  /**
   * Sends `msg` to the queue its `kind` routes to (`JOBS_CONFIG.routes`) and returns the outbox message id as a string.
   * - `msg` is parsed with `QueueMessageSchema` (plus a uuid `workspaceId`); failure → `validation_failed`, nothing sent.
   * - an unknown kind throws `Error('unknown_kind: <kind>')`.
   * - `tx` must be a member of `msg.workspaceId` (`private.is_member`: a user's active membership, or the worker claims
   *   of that workspace); otherwise `forbidden` — a tenant transaction cannot enqueue for another workspace, and a
   *   `withQueue` transaction (claims `{}`) cannot enqueue at all.
   * - `jobs.msg_id` is not written (it is always null); the `jobs` row is linked to its message through the outbox `job_id`.
   */
  async enqueue(tx: Transaction<DB>, msg: QueueMessage, opts: EnqueueOptions = {}): Promise<string> {
    const parsed = EnqueueMessageSchema.safeParse(msg);
    if (!parsed.success) throw new PlatformError('validation_failed', 'Invalid queue message', { issues: parsed.error.issues });
    const delay = DelaySchema.safeParse(opts.delaySeconds ?? 0);
    if (!delay.success) throw new PlatformError('validation_failed', 'Invalid delaySeconds', { issues: delay.error.issues });
    // (tracing) the trace bound to this transaction rides in the envelope; a message that already has one keeps it
    const message: QueueMessage = opts.untraced ? parsed.data : stampTrace(tx, parsed.data);
    const queue = routeKind(this.config.routes, message.kind);

    const member = await sql<{ ok: boolean }>`select private.is_member(${message.workspaceId}::uuid) ok`.execute(tx);
    if (!member.rows[0]?.ok) throw new PlatformError('forbidden', 'Cannot enqueue for another workspace');

    const msgId = await this.transport.send(tx, queue, message, delay.data);
    return msgId;
  }
}
