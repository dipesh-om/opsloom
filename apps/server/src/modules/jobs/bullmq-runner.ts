import { randomUUID } from 'node:crypto';
import { type BeforeApplicationShutdown, Inject, Injectable, Logger, type OnApplicationBootstrap, Optional } from '@nestjs/common';
import { type ConnectionOptions, DelayedError, type Job, Worker } from 'bullmq';
import { sql } from 'kysely';
import { QUEUE_PREFIX, redisConnectionOptions } from '../../common/redis/redis.config';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { BullmqTransport, messageAttempts, type OutboxJobData, stripAttempts } from './bullmq-transport';
import { JOBS_CONFIG, type JobsConfig } from './jobs.config';
import { JobsRunner } from './jobs.runner';
import { abortableSleep } from './abortable-sleep';
import { type ConcurrencySlot, concurrencyRetryDelayMs, WorkspaceConcurrencyLimiter } from './concurrency-limiter';
import type { QueueName } from './queues';

/** Worker lock (spec §6.6): 60 s, renewed every 30 s; one stalled redelivery. */
const WORKER_LOCK_MS = 60_000;
const WORKER_LOCK_RENEW_MS = 30_000;
const WORKER_STALLED_INTERVAL_MS = 30_000;
const WORKER_MAX_STALLED = 1;
/** How long a delivery waits for the relay's commit to make its row `dispatched` (the job can be picked up first). */
const DISPATCH_WAIT_MS = 5_000;
const DISPATCH_POLL_MS = 100;

/** The delivery ended in `dead` (ledger `dead`, `dead_letters` row): the job lands in BullMQ's failed set, kept 7 days (§6.6). */
export class DeadLetteredError extends Error {
  constructor(msgId: string) {
    super(`dead_lettered: ${msgId}`);
    this.name = 'DeadLetteredError';
  }
}

/** The handler transaction recorded nothing for this generation (infrastructure failure): the job fails and repair replays it (§6.9). */
export class DeliveryUnresolvedError extends Error {
  constructor(msgId: string) {
    super(`delivery_unresolved: ${msgId}`);
    this.name = 'DeliveryUnresolvedError';
  }
}

/** What the fence found in the outbox for a job's (id, generation). */
export type FenceState = 'dispatched' | 'pending' | 'miss';

type OutboxState = 'pending' | 'dispatched' | 'consumed' | 'dead' | 'cancelled';

/**
 * BullMQ delivery (spec §6.6): one `Worker` per queue that has a consumer, concurrency `maxInFlight`, lock 60 s renewed
 * every 30 s. Each job is one outbox generation: the fence, then `JobsRunner.deliver` (today's dispatch and three-phase
 * code over `BullmqTransport`: handler, ledger, `consumed` in one transaction; failures write a new generation; dead
 * writes `dead_letters`), then the BullMQ job completes. Inert unless `WORKER_MODE` runs workers (`all` or `worker`).
 */
@Injectable()
export class BullmqRunner implements OnApplicationBootstrap, BeforeApplicationShutdown {
  readonly #logger = new Logger('BullmqRunner');
  #workers: Worker[] = [];
  #dispatchWaitMs = DISPATCH_WAIT_MS;

  constructor(
    private readonly db: DbService,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
    @Inject(ENV) private readonly env: Env,
    private readonly runner: JobsRunner,
    private readonly transport: BullmqTransport,
    // FF1: undefined = no limit (specs without Redis); the app builds it from REDIS_URL
    @Optional() private limiter?: Pick<WorkspaceConcurrencyLimiter, 'acquire' | 'renew' | 'release' | 'renewEveryMs'> & { close?: () => Promise<void> },
  ) {
    if (!this.limiter) {
      const connection = redisConnectionOptions(env);
      if (connection) this.limiter = new WorkspaceConcurrencyLimiter(connection, WORKER_LOCK_MS);
    }
  }

  get enabled(): boolean {
    return (this.env.WORKER_MODE === 'all' || this.env.WORKER_MODE === 'worker');
  }

  isRunning(): boolean {
    return this.#workers.length > 0;
  }

  /** Test seam: how long the fence waits for the relay's commit. */
  setDispatchWaitMs(ms: number): void {
    this.#dispatchWaitMs = ms;
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    this.runner.consumerQueues(); // a duplicate or misrouted consumer fails bootstrap (and so does an unknown concurrency override)
    for (const c of this.runner.concurrencyTable()) this.#logger.log(`per-workspace concurrency ${c.queue}/${c.kinds.join('+')} = ${c.limit}`);
    this.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  /** Starts one Worker per consumer queue (idempotent). */
  start(): void {
    if (this.#workers.length > 0) return;
    const connection = redisConnectionOptions(this.env);
    if (!connection) throw new Error('BullmqRunner: REDIS_URL is not configured');
    for (const queue of this.runner.consumerQueues()) {
      const worker = new Worker<OutboxJobData>(queue, (job, token) => this.process(queue, job, token), {
        connection: connection as ConnectionOptions,
        prefix: QUEUE_PREFIX,
        concurrency: this.config.maxInFlight,
        lockDuration: WORKER_LOCK_MS,
        lockRenewTime: WORKER_LOCK_RENEW_MS,
        stalledInterval: WORKER_STALLED_INTERVAL_MS,
        maxStalledCount: WORKER_MAX_STALLED,
      });
      worker.on('error', (err) => this.#logger.warn(`worker ${queue}: ${err.message}`));
      worker.on('stalled', (jobId) => this.#logger.warn(`worker ${queue}: job ${jobId} stalled`));
      this.#workers.push(worker);
    }
  }

  /** Stops the Workers (waiting for jobs in progress). */
  async stop(): Promise<void> {
    const workers = this.#workers;
    this.#workers = [];
    await Promise.allSettled(workers.map((w) => w.close()));
    await this.limiter?.close?.();
  }

  /**
   * Fence of one job (§6.4): `miss` = the row is consumed, cancelled, dead or on another generation (superseded): ack
   * without running. `pending` on the same generation means the relay has not committed its `dispatched` mark yet.
   */
  async fence(data: OutboxJobData): Promise<FenceState> {
    const row = await this.db.withQueue(`bullmq:${data.queue}:fence`, async (tx) => {
      const r = await sql<{ state: OutboxState; generation: number }>`
        select state, generation from private.queue_outbox_state(${data.workspaceId}::uuid, ${data.id}::uuid)`.execute(tx);
      return r.rows[0];
    });
    if (!row || row.generation !== data.generation) return 'miss';
    if (row.state === 'dispatched') return 'dispatched';
    return row.state === 'pending' ? 'pending' : 'miss';
  }

  async #awaitDispatched(data: OutboxJobData): Promise<FenceState> {
    const deadline = Date.now() + this.#dispatchWaitMs;
    for (;;) {
      const state = await this.fence(data);
      if (state !== 'pending' || Date.now() >= deadline) return state;
      await abortableSleep(DISPATCH_POLL_MS, new AbortController().signal);
    }
  }

  /**
   * One BullMQ job. Returns normally when the outbox row was consumed, superseded by a retry / pause generation or
   * fence-missed; throws `DeadLetteredError` (dead) or `DeliveryUnresolvedError` (still `dispatched`: infrastructure
   * failure) so the job lands in the failed set (repair replays the latter).
   */
  async process(
    queue: QueueName,
    job: Pick<Job<OutboxJobData>, 'data' | 'stalledCounter'> & { moveToDelayed?: Job['moveToDelayed']; attemptsStarted?: number },
    token?: string,
  ): Promise<'consumed' | 'fence_miss' | 'superseded'> {
    const data = job.data;
    // FF1: the slot comes first, so a refusal costs Redis only (no Postgres fence transaction per bounce of a backlog); every
    // path out of here releases it
    const slot = await this.#takeSlot(queue, job, token);
    try {
      const fence = await this.#awaitDispatched(data);
      if (fence === 'miss') return 'fence_miss';
      // the relay never committed: the job fails; the row is still pending, so the relay re-adds the same id later (the
      // failed job is removed first, `BullmqTransport.addBulk`)
      if (fence === 'pending') throw new DeliveryUnresolvedError(data.id);
      await this.#deliver(queue, job);
    } finally {
      if (slot) {
        slot.stopRenew();
        await this.limiter?.release(slot).catch((e: Error) => this.#logger.warn(`release ${slot.key}: ${e.message}`));
      }
    }
    return this.#outcome(queue, data);
  }

  /**
   * FF1: takes one of the consumer's per-workspace slots in Redis. Over the limit, the job goes back to the delayed set for a
   * wait that grows to 60 s (`concurrencyRetryDelayMs`; `moveToDelayed` + `DelayedError`): BullMQ does not count it as an attempt, and the outbox row is
   * untouched, so nothing is recorded and the retry budget is not spent. Undefined = no limit applies.
   */
  async #takeSlot(
    queue: QueueName,
    job: Pick<Job<OutboxJobData>, 'data'> & { moveToDelayed?: Job['moveToDelayed']; attemptsStarted?: number },
    token?: string,
  ): Promise<(ConcurrencySlot & { stopRenew: () => void }) | undefined> {
    const limiter = this.limiter;
    const c = limiter ? this.runner.concurrencyOf(queue, String((job.data.message as { kind?: unknown }).kind)) : null;
    if (!limiter || !c) return undefined;
    const slot: ConcurrencySlot = { key: WorkspaceConcurrencyLimiter.key(queue, c.consumer, job.data.workspaceId), member: `${job.data.id}-${job.data.generation}-${randomUUID()}` };
    if (!(await limiter.acquire(slot, c.limit))) {
      if (!job.moveToDelayed) throw new Error(`concurrency_limit: ${slot.key}`);
      await job.moveToDelayed(Date.now() + concurrencyRetryDelayMs(job.attemptsStarted), token);
      throw new DelayedError();
    }
    // keep the slot alive for as long as this delivery runs (BullMQ renews the job lock the same way); a killed worker stops renewing
    const timer = setInterval(
      () =>
        void limiter
          .renew(slot)
          .then((ok) => ok || this.#logger.warn(`concurrency slot ${slot.key} lapsed while its delivery was still running (the limit may be exceeded)`))
          .catch((e: Error) => this.#logger.warn(`renew ${slot.key}: ${e.message}`)),
      limiter.renewEveryMs,
    );
    timer.unref();
    return { ...slot, stopRenew: () => clearInterval(timer) };
  }

  async #deliver(queue: QueueName, job: Pick<Job<OutboxJobData>, 'data' | 'stalledCounter'>): Promise<void> {
    const data = job.data;
    await this.runner.deliver(queue, {
      msgId: data.id,
      workspaceId: data.workspaceId,
      claim: data.generation,
      // the generation is only the fence (pauses move it too): deliveries = recorded failures (the envelope's attempt
      // counter) + this one + stall redeliveries (a delivery that never reported back)
      deliveries: messageAttempts(data.message) + 1 + (job.stalledCounter ?? 0),
      message: stripAttempts(data.message),
    });
  }

  async #outcome(queue: QueueName, data: OutboxJobData): Promise<'consumed' | 'superseded'> {
    const after = await this.db.withQueue(`bullmq:${queue}:outcome`, async (tx) => {
      const r = await sql<{ state: OutboxState; generation: number }>`
        select state, generation from private.queue_outbox_state(${data.workspaceId}::uuid, ${data.id}::uuid)`.execute(tx);
      return r.rows[0];
    });
    if (after?.state === 'dead') throw new DeadLetteredError(data.id);
    // still dispatched: nothing re-adds this id; the failed job is only a mirror and repair replays the row under a new generation
    if (after && after.state === 'dispatched' && after.generation === data.generation) throw new DeliveryUnresolvedError(data.id);
    return after && after.generation !== data.generation && after.state === 'pending' ? 'superseded' : 'consumed';
  }
}
