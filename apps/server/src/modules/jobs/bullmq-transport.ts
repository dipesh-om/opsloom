import type { OnApplicationShutdown } from '@nestjs/common';
import { uuidv7 } from '@wb/types';
import { type ConnectionOptions, type JobsOptions, Queue } from 'bullmq';
import type { RedisOptions } from 'ioredis';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { QUEUE_PREFIX } from '../../common/redis/redis.config';
import type { DB } from '../../db/schema.generated';
import { assertQueueName } from './consumer.decorator';

/** Identifies a message: its queue, the outbox row id (a string) and its workspace (the outbox is keyed by it). */
export interface MessageKey {
  queue: string;
  msgId: string;
  workspaceId: string;
}

/**
 * One message a delivery works on. `claim` is the delivery's fencing token: the outbox `generation`, `null` = not fenced on a claim.
 */
export interface MessageRef extends MessageKey {
  claim: number | null;
}

/**
 * A message handed to a delivery. `claim` is the fence token (`MessageRef.claim`: the outbox `generation`);
 * `deliveries` is how often this message has been delivered: the redelivery limit and
 * `ctx.attempt` use it, never the fence token.
 */
export interface ClaimedMessage {
  msgId: string;
  claim: number;
  deliveries: number;
  message: unknown;
  /** The outbox row's workspace: known even when `message` is not a readable `QueueMessage` (an invalid body). */
  workspaceId?: string;
}

/** The queues `public.queue_outbox.queue` accepts (migration 0022). */
export const OUTBOX_QUEUES = ['wb_jobs', 'wb_events', 'inflow_jobs', 'wb_maintenance', 'wb_platform'] as const;

/** Completed BullMQ jobs are kept 24 h (the `jobId` dedupe window, spec §6.4); failed ones 7 days (§6.6). */
const COMPLETED_KEEP_SECONDS = 24 * 3600;
const FAILED_KEEP_SECONDS = 7 * 24 * 3600;
/** How long the relay waits for Redis inside its transaction before the add fails (and the claim rolls back). */
const ADD_TIMEOUT_MS = 10_000;

/**
 * The message envelope key that counts real delivery attempts (failures; not pauses). The outbox `generation` is only
 * the fence / jobId and also moves on pauses, so attempts live beside the message (no schema change): `retryIn` bumps
 * it, `resend` keeps it (unless asked to count), `replay` clears it. The runner strips it before delivering.
 */
const ATTEMPTS_KEY = '_wbAttempts';
export const messageAttempts = (message: unknown): number => {
  const n = Number((message as Record<string, unknown> | null)?.[ATTEMPTS_KEY]);
  return Number.isInteger(n) && n > 0 ? n : 0;
};
export function stripAttempts(message: unknown): unknown {
  if (message === null || typeof message !== 'object' || !(ATTEMPTS_KEY in (message as object))) return message;
  const { [ATTEMPTS_KEY]: _drop, ...rest } = message as Record<string, unknown>;
  return rest;
}

const isGuid = (s: unknown): s is string => typeof s === 'string' && z.guid().safeParse(s).success;

/**
 * The BullMQ `jobId` of generation `generation` of outbox row `id`. Spec §6.4 spells it `<id>:<generation>`, but BullMQ
 * 6.3 refuses a custom id with exactly one `:` ("Custom Id cannot contain :"; confirmed on the local Redis in Q3), so the
 * separator is `-` (a uuid has no trailing `-<digits>`, so `parseJobId` splits at the last one).
 */
export const outboxJobId = (id: string, generation: number): string => `${id}-${generation}`;

export function parseJobId(jobId: string): { id: string; generation: number } | null {
  const cut = jobId.lastIndexOf('-');
  const generation = Number(jobId.slice(cut + 1));
  if (cut <= 0 || !Number.isInteger(generation) || generation < 0) return null;
  return { id: jobId.slice(0, cut), generation };
}

/** One outbox row the relay hands to Redis. */
export interface OutboxDispatch {
  workspaceId: string;
  id: string;
  queue: string;
  generation: number;
  message: unknown;
  /** Milliseconds until the job may run (0 = now). */
  delayMs: number;
}

/** The data of a BullMQ job: enough for the runner to fence and deliver without reading the outbox first. */
export interface OutboxJobData {
  workspaceId: string;
  id: string;
  generation: number;
  queue: string;
  message: unknown;
}

const messageJobId = (message: unknown): string | null => {
  const j = (message as { jobId?: unknown } | null)?.jobId;
  return isGuid(j) ? j : null;
};
const messageWorkspace = (message: unknown, queue: string): string => {
  const ws = (message as { workspaceId?: unknown } | null)?.workspaceId;
  if (!isGuid(ws)) throw new Error(`send: message for queue ${queue} has no valid workspaceId`);
  return ws;
};
const seconds = (delaySeconds: number): number => (Number.isFinite(delaySeconds) ? Math.max(0, delaySeconds) : 0);

/**
 * The queue transport under `JobsService.enqueue`, `EngineJobsService.queueMany`, `EventBus` and the runner (spec §6.2): the one
 * BullMQ backend (spec §6.2-§6.7). Every method issues its SQL on the caller's Kysely transaction (it never opens one), so
 * transaction boundaries are the callers'. Postgres is the truth: every `BullmqTransport` operation is SQL on the caller's
 * transaction against `public.queue_outbox` (state `pending` / `dispatched` / `consumed` / `dead` / `cancelled`, the claim
 * token is the row's `generation`). Redis only carries the dispatch: the `OutboxRelay` adds `<id>-<generation>` jobs
 * through `addBulk`, the `BullmqRunner` Worker delivers them, and the fence is `state = 'dispatched'` + `generation`.
 *
 * `connection` is the ioredis options for BullMQ (`redisConnectionOptions`); the `Queue` objects are created lazily, so
 * a transport used only for its SQL never connects.
 */
export class BullmqTransport implements OnApplicationShutdown {
  readonly #queues = new Map<string, Queue>();
  #addTimeoutMs = ADD_TIMEOUT_MS;

  constructor(private readonly connection?: RedisOptions) {}

  /** Test seam: the finite bound on `addBulk`. */
  setAddTimeoutMs(ms: number): void {
    this.#addTimeoutMs = ms;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close();
  }

  // ---- Redis side (relay, repair) -------------------------------------------------------------------------------

  /** The BullMQ `Queue` of `name` (prefix `{wb}`), created on first use. */
  queue(name: string): Queue {
    assertQueueName(name); // the producers (`send`) additionally restrict to OUTBOX_QUEUES
    let q = this.#queues.get(name);
    if (!q) {
      if (!this.connection) throw new Error('BullmqTransport: REDIS_URL is not configured');
      // a producer must fail fast when Redis is down (the relay holds a Postgres transaction): no offline command queue
      q = new Queue(name, { connection: { ...this.connection, enableOfflineQueue: false } as ConnectionOptions, prefix: QUEUE_PREFIX });
      q.on('error', () => undefined); // connection errors surface as failed calls (addBulk), not as unhandled events
      this.#queues.set(name, q);
    }
    return q;
  }

  /**
   * `addBulk` of rows of one queue, bounded by `ADD_TIMEOUT_MS`. A job id BullMQ still retains while it is waiting /
   * delayed / active (a crash between this call and the relay's commit re-adds it) is left alone, so a re-add never
   * duplicates (§6.4). A retained `failed` or `completed` job of the same id would make the add a silent no-op (a lost
   * message once the row is marked dispatched), so it is removed first.
   */
  async addBulk(queue: string, rows: OutboxDispatch[]): Promise<void> {
    if (rows.length === 0) return;
    const work = this.#addBulk(queue, rows);
    work.catch(() => undefined); // a late failure after the timeout must not be unhandled
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`addBulk ${queue}: Redis did not answer within ${this.#addTimeoutMs} ms`)), this.#addTimeoutMs);
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #addBulk(queue: string, rows: OutboxDispatch[]): Promise<void> {
    const q = this.queue(queue);
    await Promise.all(
      rows.map(async (r) => {
        const job = await q.getJob(outboxJobId(r.id, r.generation));
        if (!job) return;
        const state = await job.getState();
        if (state === 'failed' || state === 'completed') await job.remove().catch(() => undefined); // gone already is fine
      }),
    );
    await q.addBulk(
      rows.map((r) => {
        const data: OutboxJobData = { workspaceId: r.workspaceId, id: r.id, generation: r.generation, queue, message: r.message };
        const opts: JobsOptions = {
          jobId: outboxJobId(r.id, r.generation),
          delay: Math.max(0, Math.ceil(r.delayMs)),
          attempts: 1, // retries are ledger generations, never BullMQ's (S3)
          removeOnComplete: { age: COMPLETED_KEEP_SECONDS },
          removeOnFail: { age: FAILED_KEEP_SECONDS },
        };
        return { name: 'msg', data, opts };
      }),
    );
  }

  /** `Queue.getJobState` of one generation (`waiting`, `delayed`, `active`, `completed`, `failed`, `unknown`; repair, §6.9). */
  jobState(queue: string, id: string, generation: number): Promise<string> {
    return this.queue(queue).getJobState(outboxJobId(id, generation));
  }

  /** Readiness: resolves when Redis answers a round trip on the BullMQ connection (`Queue.isPaused`); rejects otherwise. */
  async ping(): Promise<void> {
    await this.queue(OUTBOX_QUEUES[0]).isPaused();
  }

  async close(): Promise<void> {
    const open = [...this.#queues.values()];
    this.#queues.clear();
    await Promise.allSettled(open.map((q) => q.close()));
  }

  // ---- producers --------------------------------------------------------------------------------------------------

  /** Sends `message` to `queue`, visible after `delaySeconds`; returns the message id (the outbox row id). Runs on the caller's transaction. */
  async send(tx: Transaction<DB>, queue: string, message: unknown, delaySeconds: number): Promise<string> {
    return (await this.sendBatch(tx, queue, [message], delaySeconds))[0];
  }

  /** `send` for several messages of one queue and one delay, in one statement; ids come back in input order. */
  async sendBatch(tx: Transaction<DB>, queue: string, messages: unknown[], delaySeconds: number): Promise<string[]> {
    assertOutboxQueue(queue);
    if (messages.length === 0) return [];
    // ids are generated here (uuid v7) so the caller gets them back in input order
    const ids = messages.map(() => uuidv7());
    const workspaces = messages.map((m) => messageWorkspace(m, queue));
    const jobs = messages.map(messageJobId);
    await sql`
      insert into public.queue_outbox (workspace_id, id, queue, message, job_id, available_at)
      select m.ws, m.id, ${queue}::text, m.msg, m.job, now() + make_interval(secs => ${seconds(delaySeconds)}::double precision)
      from unnest(${workspaces}::uuid[], ${ids}::uuid[], ${messages.map((m) => JSON.stringify(m))}::jsonb[], ${jobs}::uuid[]) as m(ws, id, msg, job)`.execute(tx);
    await sql`select pg_notify('wb_outbox', ${queue}::text)`.execute(tx);
    return ids;
  }

  /**
   * Moves a payload to the dead-letter queue `dlq` (`dead_letters`). With `from`, also removes
   * that message (not fenced) from its source queue, in the same transaction: the delivery is over.
   */
  async deadLetter(tx: Transaction<DB>, dlq: string, payload: unknown, from?: MessageKey): Promise<void> {
    const dead = (payload ?? {}) as { queue?: unknown; message?: unknown; error?: unknown };
    let ws: string | null = isGuid(from?.workspaceId) ? from.workspaceId : isGuid((dead.message as { workspaceId?: unknown } | null)?.workspaceId) ? (dead.message as { workspaceId: string }).workspaceId : null;
    if (!ws && from && isGuid(from.msgId)) {
      // an invalid body (the runner could not read its workspace): the outbox row knows it
      ws = (await sql<{ workspace_id: string }>`select workspace_id::text from public.queue_outbox where id = ${from.msgId}::uuid limit 1`.execute(tx)).rows[0]?.workspace_id ?? null;
    }
    if (ws) {
      await sql`
        insert into public.dead_letters (workspace_id, queue, source_queue, message, error, job_id)
        values (${ws}::uuid, ${dlq}::text, ${from?.queue ?? (typeof dead.queue === 'string' ? dead.queue : dlq)}::text,
                ${JSON.stringify(payload)}::jsonb, ${typeof dead.error === 'string' ? dead.error : null}, ${messageJobId(dead.message)}::uuid)`.execute(tx);
    }
    if (from && ws) {
      await sql`
        update public.queue_outbox set state = 'dead'
        where workspace_id = ${ws}::uuid and id = ${from.msgId}::uuid and state in ('pending', 'dispatched')`.execute(tx);
    }
  }

  /** Drops a message that has not run (`state = 'cancelled'`); used before a replay. */
  async cancel(tx: Transaction<DB>, key: MessageKey): Promise<void> {
    await sql`
      update public.queue_outbox set state = 'cancelled'
      where workspace_id = ${key.workspaceId}::uuid and id = ${key.msgId}::uuid and state in ('pending', 'dispatched')`.execute(tx);
  }

  // ---- delivery (the Worker delivers; the fence is the outbox row) -----------------------------------------------

  /** Row-locks the message if `ref.claim` still owns it; false = gone or re-claimed (the fence of every delivery transaction). */
  async lockClaim(tx: Transaction<DB>, ref: MessageRef): Promise<boolean> {
    const r = await sql`
      select 1 from public.queue_outbox
      where workspace_id = ${ref.workspaceId}::uuid and id = ${ref.msgId}::uuid and state = 'dispatched'
        ${ref.claim === null ? sql`` : sql`and generation = ${ref.claim}::int`}
      for update`.execute(tx);
    return r.rows.length > 0;
  }

  /** Row-locks the message whatever its claim and returns the current claim token; null = gone. */
  async lockMessage(tx: Transaction<DB>, key: MessageKey): Promise<number | null> {
    const r = await sql<{ generation: number }>`
      select generation from public.queue_outbox
      where workspace_id = ${key.workspaceId}::uuid and id = ${key.msgId}::uuid and state in ('pending', 'dispatched')
      for update`.execute(tx);
    return r.rows[0]?.generation ?? null;
  }

  /** Ack (spec §6.4 fence): marks the message `consumed` only from `dispatched` (and, with a claim, from that generation; null claim = not fenced). False = nothing removed. */
  async ack(tx: Transaction<DB>, ref: MessageRef): Promise<boolean> {
    const r = await sql`
      update public.queue_outbox set state = 'consumed', consumed_at = now()
      where workspace_id = ${ref.workspaceId}::uuid and id = ${ref.msgId}::uuid and state = 'dispatched'
        ${ref.claim === null ? sql`` : sql`and generation = ${ref.claim}::int`}
      returning 1`.execute(tx);
    return r.rows.length > 0;
  }

  /** Re-delivers as a fresh copy after `delaySeconds` and removes the old one: the pause / `keepMessage` path (outbox: new generation; a pause spends no attempt unless `countAttempt`). Returns the id. */
  async resend(tx: Transaction<DB>, from: MessageKey & { claim?: number | null }, message: unknown, delaySeconds: number, opts?: { countAttempt?: boolean }): Promise<string> {
    await this.#nextGeneration(tx, from, delaySeconds, stripAttempts(message), opts?.countAttempt === true);
    return from.msgId;
  }

  /** Retry in place: the same message, claim released, next delivery after `delaySeconds` (outbox: new generation, same id). */
  async retryIn(tx: Transaction<DB>, ref: MessageRef, delaySeconds: number): Promise<void> {
    await this.#nextGeneration(tx, ref, delaySeconds, undefined, true);
  }

  /**
   * New generation, back to `pending`. The generation is only the fence; the attempt counter (`ATTEMPTS_KEY` in the
   * message) moves only when `countAttempt` (a real failure), so pauses never spend attempts.
   */
  async #nextGeneration(tx: Transaction<DB>, key: MessageKey & { claim?: number | null }, delaySeconds: number, message: unknown, countAttempt: boolean): Promise<void> {
    const claim = key.claim ?? null;
    const attempts = sql`coalesce((message ->> ${sql.lit(ATTEMPTS_KEY)})::int, 0)`;
    const base = message === undefined ? sql`message` : sql`${JSON.stringify(message)}::jsonb`;
    const nextMessage = countAttempt
      ? sql`jsonb_set(${base}, array[${sql.lit(ATTEMPTS_KEY)}], to_jsonb(${attempts} + 1))`
      : message === undefined
        ? sql`message`
        : sql`case when message ? ${sql.lit(ATTEMPTS_KEY)} then ${base} || jsonb_build_object(${sql.lit(ATTEMPTS_KEY)}, message -> ${sql.lit(ATTEMPTS_KEY)}) else ${base} end`;
    const r = await sql`
      update public.queue_outbox
      set state = 'pending', generation = generation + 1, dispatched_at = null,
          available_at = now() + make_interval(secs => ${seconds(delaySeconds)}::double precision)
          , message = ${nextMessage}
      where workspace_id = ${key.workspaceId}::uuid and id = ${key.msgId}::uuid and state = 'dispatched'
        ${claim === null ? sql`` : sql`and generation = ${claim}::int`}
      returning 1`.execute(tx);
    if (r.rows.length === 0) throw new Error(`outbox ${key.queue}/${key.msgId}: not dispatched under this generation (claim lost)`);
    await sql`select pg_notify('wb_outbox', ${key.queue}::text)`.execute(tx);
  }

  // ---- observability ---------------------------------------------------------------------------------------------
}

function assertOutboxQueue(queue: string): void {
  if (!(OUTBOX_QUEUES as readonly string[]).includes(queue)) throw new Error(`unknown queue: ${queue}`);
  assertQueueName(queue);
}
