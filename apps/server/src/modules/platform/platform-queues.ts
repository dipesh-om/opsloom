import { Inject, Injectable } from '@nestjs/common';
import {
  type Page,
  type PlatformDeadLetterDTO,
  PlatformDeadLetterDTOSchema,
  type QueueName,
  type QueueStatsDTO,
  QueueStatsDTOSchema,
  type QueueWorkspaceDepthDTO,
  QueueWorkspaceDepthDTOSchema,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { JOBS_CONFIG, type JobsConfig } from '../jobs/jobs.config';
import type { PlatformContext } from './platform-context';

export type DlqName = 'wb_dlq' | 'inflow_dlq';

/** One dead letter as replay needs it: the workspace it names and the whole inner queue message (payload included; server side only). */
export interface DeadLetterRecord {
  workspaceId: string;
  workspaceStatus: string;
  message: unknown;
  subscriber: string | null;
}

export const PLATFORM_QUEUES = Symbol('PLATFORM_QUEUES');

/**
 * The one door from the platform module to the queue backend (D5, H3). Queues moved from pgmq to the outbox + BullMQ: only an
 * adapter changed, never the services, DTOs or routes. Sending stays on `JobsService.enqueue`, which is already backend-neutral.
 * The list methods return metadata only (no payloads); `readDeadLetter` / `takeDeadLetter` are the only methods that return
 * a message body and they never reach a response.
 */
export interface PlatformQueues {
  stats(ctx: PlatformContext): Promise<QueueStatsDTO[]>;
  workspaceDepths(ctx: PlatformContext, queue: QueueName, limit: number): Promise<QueueWorkspaceDepthDTO[]>;
  deadLetters(ctx: PlatformContext, queue: DlqName, q: { workspace?: string; before?: string; limit: number }): Promise<Page<PlatformDeadLetterDTO>>;
  /** The dead letter (null when it is gone or names no valid workspace); `platform_admin`. */
  readDeadLetter(ctx: PlatformContext, queue: DlqName, msgId: string): Promise<DeadLetterRecord | null>;
  /** As `readDeadLetter`, inside a platform worker transaction, taking the message so a concurrent replay or discard waits. */
  takeDeadLetter(tx: Transaction<DB>, queue: DlqName, msgId: string): Promise<DeadLetterRecord | null>;
  /** Closes a dead letter (replayed or discarded) inside `tx`; false when it is already closed or gone. */
  archive(tx: Transaction<DB>, queue: DlqName, msgId: string, how: 'replayed' | 'discarded'): Promise<boolean>;
  /**
   * Deletes every queued message of workspace `ws` (work queues and dead letters) inside `tx`, except `keep` (the claimed
   * message of the purge itself, which the job driver deletes). Returns the number of messages removed. Part of a workspace
   * purge: nothing may stay queued for a workspace that is about to stop existing.
   */
  dropWorkspaceMessages(tx: Transaction<DB>, ws: string, keep: { queue: QueueName; msgId: string }): Promise<number>;
  /** The system schedulers' `wb_*` jobs (`scheduler_runs`) and the outcome of each one's last run (no run message, which can carry SQL error text). */
  schedulerStatus(ctx: PlatformContext): Promise<SchedulerJobStatus[]>;
}

export interface SchedulerJobStatus {
  job: string;
  lastRunAt: string | null;
  /** null while the job never ran or its last run is still in progress. */
  lastStatus: 'succeeded' | 'failed' | null;
}

const MSG_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The queue_outbox adapter: wraps the `private.platform_*` helpers over `queue_outbox` and `dead_letters`. */
@Injectable()
export class OutboxPlatformQueues implements PlatformQueues {
  constructor(
    private readonly db: DbService,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
  ) {}

  stats(ctx: PlatformContext): Promise<QueueStatsDTO[]> {
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<{ queue: string; depth: string; oldest: number | null; dlq: string; paused: string }>`
        select queue, depth::text, oldest_age_seconds as oldest, dlq_depth::text as dlq, paused_workspaces::text as paused
        from private.platform_queue_stats(${this.config.queueDepthPause}::int)`.execute(tx);
      return r.rows.map((x) =>
        QueueStatsDTOSchema.parse({ queue: x.queue, depth: Number(x.depth), oldestAgeSeconds: x.oldest, dlqDepth: Number(x.dlq), pausedWorkspaces: Number(x.paused) }),
      );
    });
  }

  workspaceDepths(ctx: PlatformContext, queue: QueueName, limit: number): Promise<QueueWorkspaceDepthDTO[]> {
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<{ id: string; slug: string; queue: string; depth: string; at: string }>`
        select workspace_id::text as id, workspace_slug as slug, queue, depth::text, to_char(sampled_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as at
        from private.platform_queue_workspaces(${queue}, ${limit}::int)`.execute(tx);
      return r.rows.map((x) =>
        QueueWorkspaceDepthDTOSchema.parse({ workspaceId: x.id, workspaceSlug: x.slug, queue: x.queue, depth: Number(x.depth), sampledAt: x.at }),
      );
    });
  }

  deadLetters(ctx: PlatformContext, queue: DlqName, q: { workspace?: string; before?: string; limit: number }): Promise<Page<PlatformDeadLetterDTO>> {
    if (q.before !== undefined && !MSG_ID_RE.test(q.before)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<Record<string, unknown>>`
        select msg_id::text as "msgId", queue, workspace_id::text as "workspaceId", workspace_slug as "workspaceSlug", kind,
               job_id as "jobId", subscriber, reason, attempts, to_char(dead_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as "deadAt",
               error_code as "errorCode", error_excerpt as "errorExcerpt"
        from private.platform_dlq(${queue}, ${q.workspace ?? null}::uuid, ${q.before ?? null}::uuid, ${q.limit}::int)`.execute(tx);
      const items = r.rows.map((x) => PlatformDeadLetterDTOSchema.parse({ ...x, workspaceId: x.workspaceId ?? '', workspaceSlug: x.workspaceSlug ?? '' }));
      return { items, nextCursor: items.length >= q.limit ? items[items.length - 1].msgId : null };
    });
  }

  readDeadLetter(ctx: PlatformContext, queue: DlqName, msgId: string): Promise<DeadLetterRecord | null> {
    return this.db.withPlatform(ctx, (tx) => this.#message(tx, queue, msgId, false));
  }

  takeDeadLetter(tx: Transaction<DB>, queue: DlqName, msgId: string): Promise<DeadLetterRecord | null> {
    return this.#message(tx, queue, msgId, true);
  }

  async archive(tx: Transaction<DB>, queue: DlqName, msgId: string, how: 'replayed' | 'discarded'): Promise<boolean> {
    if (!MSG_ID_RE.test(msgId)) return false;
    const r = await sql<{ ok: boolean }>`select private.platform_dlq_archive(${queue}, ${msgId}::uuid, ${how}) as ok`.execute(tx);
    return r.rows[0]?.ok === true;
  }

  async dropWorkspaceMessages(tx: Transaction<DB>, ws: string, keep: { queue: QueueName; msgId: string }): Promise<number> {
    if (!MSG_ID_RE.test(keep.msgId)) throw new Error('invalid_msg_id');
    const r = await sql<{ n: string }>`select private.platform_purge_messages(${ws}::uuid, ${keep.queue}::text, ${keep.msgId}::uuid)::text as n`.execute(tx);
    return Number(r.rows[0]?.n ?? 0);
  }

  schedulerStatus(ctx: PlatformContext): Promise<SchedulerJobStatus[]> {
    return this.db.withPlatform(ctx, async (tx) => {
      await sql`select set_config('statement_timeout', '3000ms', true)`.execute(tx);
      const r = await sql<{ jobname: string; at: string | null; status: string | null }>`
        select jobname, to_char(last_start at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as at, last_status as status
        from private.platform_cron_status()`.execute(tx);
      return r.rows.map((x) => ({ job: x.jobname, lastRunAt: x.at, lastStatus: x.status === 'succeeded' || x.status === 'failed' ? x.status : null }));
    });
  }

  async #message(tx: Transaction<DB>, queue: DlqName, msgId: string, lock: boolean): Promise<DeadLetterRecord | null> {
    if (!MSG_ID_RE.test(msgId)) return null;
    const r = await sql<{ workspace_id: string; message: unknown; subscriber: string | null; workspace_status: string }>`
      select workspace_id, message, subscriber, workspace_status from private.platform_dlq_message(${queue}, ${msgId}::uuid, ${lock})`.execute(tx);
    const x = r.rows[0];
    return x ? { workspaceId: x.workspace_id, workspaceStatus: x.workspace_status, message: x.message, subscriber: x.subscriber } : null;
  }
}
