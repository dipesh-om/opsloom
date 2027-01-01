import { type BeforeApplicationShutdown, Inject, Injectable, Logger, type OnApplicationBootstrap, Optional } from '@nestjs/common';
import { USER_SCHEDULE_TZ } from '@wb/types';
import { type ConnectionOptions, Queue, Worker } from 'bullmq';
import { sql } from 'kysely';
import { QUEUE_PREFIX, redisConnectionOptions } from '../../common/redis/redis.config';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { nextInvokerRun } from '../../common/schedule/schedule-next';
import { BullmqTransport } from './bullmq-transport';

/** The BullMQ queue of the system schedulers (spec §7.2). Not a workspace queue: never routed, never paused. */
const SYSTEM_QUEUE = 'wb_system';
/** Per-tick statement timeout (spec §7.2). */
const SCHEDULER_STATEMENT_TIMEOUT_MS = 55_000;
/** Rows per page of the invoker backfill / repair sweep. */
const INVOKER_SWEEP_PAGE = 500;
/** A `dispatched` outbox row older than this is a repair candidate (spec §6.9). */
const REPAIR_STALE_SECONDS = 300;
/** Candidates per `wb_queue_repair` tick; the rest goes next minute. */
const REPAIR_BATCH = 500;
/** Concurrent Redis state checks per repair tick, and the bound on each. */
const REDIS_CONCURRENCY = 20;
const REDIS_CALL_TIMEOUT_MS = 3000;

export interface SystemSchedulerDef {
  /** Scheduler id = BullMQ job name = `scheduler_runs.job` (the old pg_cron job name where one existed). */
  id: string;
  pattern: string;
  /** The SQL function the tick calls (null: the handler is TypeScript). */
  call: 'select private.enqueue_due_syncs()' | 'select private.enqueue_due_timers()' | 'select private.wb_housekeeping()'
    | 'select private.enqueue_payment_reconcile()' | 'select private.enqueue_due_invokers()' | 'select private.enqueue_platform_ticks()' | 'select private.enqueue_db_role_checks()' | 'select private.enqueue_secrets_rewraps()' | 'select private.enqueue_due_reports()' | 'select private.wb_expire_trace_payloads()' | null;
}

/**
 * Every system scheduler (spec §7.2), same cadence and same SQL call as the pg_cron job each replaces. Declared in one
 * place: a scheduler that is no longer listed here is removed from Redis at boot.
 */
export const SYSTEM_SCHEDULERS: readonly SystemSchedulerDef[] = Object.freeze([
  { id: 'wb_due_syncs', pattern: '* * * * *', call: 'select private.enqueue_due_syncs()' },
  { id: 'wb_due_timers', pattern: '* * * * *', call: 'select private.enqueue_due_timers()' },
  // leases, buckets, idempotency keys, event deliveries, outbox retention, Inflow reaper, reconcile_jobs
  { id: 'wb_maintenance', pattern: '*/5 * * * *', call: 'select private.wb_housekeeping()' },
  // tracing Q6: events.payload and integration_calls.inputs/output are scrubbed at 90 days, like job payloads
  { id: 'wb_trace_expiry', pattern: '*/5 * * * *', call: 'select private.wb_expire_trace_payloads()' },
  { id: 'wb_payments_reconcile', pattern: '*/5 * * * *', call: 'select private.enqueue_payment_reconcile()' },
  { id: 'wb_due_invokers', pattern: '* * * * *', call: 'select private.enqueue_due_invokers()' },
  // Track X: grant expiries and workspace purges that are due become wb_platform messages (deduplicated by platform_ticks)
  { id: 'wb_platform_tick', pattern: '*/5 * * * *', call: 'select private.enqueue_platform_ticks()' },
  // Track X2: one db_roles.check per live workspace on wb_platform, spread over the hour (the old plan's pg_cron job of the same name)
  { id: 'wb_db_role_drift', pattern: '0 * * * *', call: 'select private.enqueue_db_role_checks()' },
  // PQ FF2: a KEK rotation reaches the stored DEKs: one secrets.rewrap per workspace that holds a DEK, daily (idempotent, deduplicated per day)
  { id: 'wb_secrets_rewrap', pattern: '17 3 * * *', call: 'select private.enqueue_secrets_rewraps()' },
  // Track AN Task 26: scheduled and change-triggered report refreshes (migration 0027)
  { id: 'wb_due_reports', pattern: '* * * * *', call: 'select private.enqueue_due_reports()' },
  // S1 review item: enabled schedule invokers left with a null next_run_at get one computed in TypeScript
  { id: 'wb_invoker_repair', pattern: '*/5 * * * *', call: null },
  // spec §6.9: stale `dispatched` outbox rows whose BullMQ job is gone go back to `pending` (TypeScript handler: asks Redis)
  { id: 'wb_queue_repair', pattern: '* * * * *', call: null },
  // Config as code Task 28: locked workspaces are compared with the hashes of their last apply (handler registered by ConfigDriftService)
  { id: 'wb_config_drift', pattern: '0 * * * *', call: null },
  // CE-L4: verified custom login hosts are re-checked (handler registered by BrandingHostService, see `registerHandler`)
  { id: 'wb_host_reverify', pattern: '*/10 * * * *', call: null },
  // Q19: the birthday rule of every table that has one enabled (handler registered by BirthdayRuleService); idempotent per person and year, so it may tick often
  { id: 'wb_birthday', pattern: '*/30 * * * *', call: null },
]);

/** The slice of a BullMQ `Queue` the registration uses (a fake in unit tests). */
export interface SchedulerQueueLike {
  upsertJobScheduler(id: string, repeat: { pattern: string; tz: string }, template: { name: string; data: object; opts: object }): Promise<unknown>;
  getJobSchedulers(start?: number, end?: number, asc?: boolean): Promise<{ key?: string | null; id?: string | null }[]>;
  removeJobScheduler(id: string): Promise<unknown>;
}

/**
 * Upserts every declared scheduler (stable id, so any number of processes and restarts converge on the same definitions)
 * and removes the ones no longer declared. Returns the removed ids.
 */
export async function registerSystemSchedulers(queue: SchedulerQueueLike, defs: readonly SystemSchedulerDef[] = SYSTEM_SCHEDULERS): Promise<string[]> {
  for (const d of defs) {
    await queue.upsertJobScheduler(d.id, { pattern: d.pattern, tz: USER_SCHEDULE_TZ }, { name: d.id, data: {}, opts: { removeOnComplete: 10, removeOnFail: 50 } });
  }
  const declared = new Set(defs.map((d) => d.id));
  const removed: string[] = [];
  for (const s of await queue.getJobSchedulers(0, -1)) {
    const id = s.id ?? s.key;
    if (id && !declared.has(id)) {
      await queue.removeJobScheduler(id);
      removed.push(id);
    }
  }
  return removed;
}

/**
 * The app-side replacement of every pg_cron job (spec §7.2). Runs only in a process whose `WORKER_MODE` is `all` or `worker`
 * and whose `SYSTEM_SCHEDULERS_ENABLED` is not "false". Each tick is one short `withQueue` transaction (claims `{}`,
 * `statement_timeout` 55 s) that calls the old SQL function and upserts `public.scheduler_runs`; a failure is recorded in a second transaction
 * and rethrown (BullMQ keeps the failed job; the next tick runs anyway). The handlers are idempotent (skip locked,
 * idempotency keys, the payments advisory lock), so a double fire costs work, never a duplicate effect.
 */
@Injectable()
export class SystemSchedulers implements OnApplicationBootstrap, BeforeApplicationShutdown {
  readonly #logger = new Logger('SystemSchedulers');
  #queue: Queue | null = null;
  #worker: Worker | null = null;
  #queueName = SYSTEM_QUEUE;
  readonly #handlers = new Map<string, () => Promise<void>>();

  constructor(
    private readonly db: DbService,
    @Inject(ENV) private readonly env: Env,
    @Optional() private readonly transport?: BullmqTransport,
  ) {}

  get enabled(): boolean {
    return (this.env.WORKER_MODE === 'all' || this.env.WORKER_MODE === 'worker') && this.env.SYSTEM_SCHEDULERS_ENABLED !== false;
  }

  /** A module's own TypeScript handler for a declared scheduler with `call: null` (CE-L4: `wb_host_reverify`). A tick with no handler registered records ok and does nothing. */
  registerHandler(id: string, fn: () => Promise<void>): void {
    this.#handlers.set(id, fn);
  }

  /** Test seam: a unique queue name per spec. */
  setQueueName(name: string): void {
    this.#queueName = name;
  }

  isRunning(): boolean {
    return this.#worker !== null;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    try {
      await this.start();
    } catch (e) {
      // Redis is down at boot: the app stays up (every tick is idempotent); a restart registers again
      this.#logger.error(`system schedulers not started: ${(e as Error).message}`);
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  async start(): Promise<void> {
    if (this.#worker) return;
    const connection = redisConnectionOptions(this.env);
    if (!connection) throw new Error('SystemSchedulers: REDIS_URL is not configured');
    const prefix = QUEUE_PREFIX;
    const queue = new Queue(this.#queueName, { connection: connection as ConnectionOptions, prefix });
    queue.on('error', (err) => this.#logger.warn(`queue ${this.#queueName}: ${err.message}`));
    this.#queue = queue;
    const worker = new Worker(this.#queueName, (job) => this.runTick(job.name), { connection: connection as ConnectionOptions, prefix, concurrency: SYSTEM_SCHEDULERS.length });
    worker.on('error', (err) => this.#logger.warn(`worker ${this.#queueName}: ${err.message}`));
    this.#worker = worker;
    const removed = await registerSystemSchedulers(queue);
    if (removed.length > 0) this.#logger.log(`removed undeclared schedulers: ${removed.join(', ')}`);
    // one-off backfill for invokers created before S1 (nothing else fills a null next_run_at until its first fire)
    void this.runTick('wb_invoker_repair').catch((e: Error) => this.#logger.warn(`invoker backfill: ${e.message}`));
  }

  async stop(): Promise<void> {
    const [worker, queue] = [this.#worker, this.#queue];
    this.#worker = this.#queue = null;
    await Promise.allSettled([worker?.close(), queue?.close()]);
  }

  /** One tick of scheduler `id`; throws for an undeclared id or when the call failed (after recording it). */
  async runTick(id: string): Promise<void> {
    const def = SYSTEM_SCHEDULERS.find((d) => d.id === id);
    if (!def) throw new Error(`unknown system scheduler: ${id}`);
    const started = Date.now();
    try {
      if (id === 'wb_queue_repair') {
        await this.#repairOutbox(started);
      } else if (id === 'wb_host_reverify' || id === 'wb_config_drift') {
        const handler = this.#handlers.get(id);
        if (handler) await handler();
        else this.#logger.warn(`no handler registered for ${id}; the tick did nothing`);
        await this.db.withQueue(`scheduler:${id}`, (tx) => this.#record(tx, id, 'ok', null, Date.now() - started));
      } else {
        await this.db.withQueue(`scheduler:${id}`, async (tx) => {
          await sql`select set_config('statement_timeout', ${String(SCHEDULER_STATEMENT_TIMEOUT_MS)}, true)`.execute(tx);
          if (def.call) await sql.raw(def.call).execute(tx);
          else await this.#repairInvokers(tx);
          await this.#record(tx, id, 'ok', null, Date.now() - started);
        });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.db
        .withQueue(`scheduler:${id}:error`, (tx) => this.#record(tx, id, 'error', message.slice(0, 500), Date.now() - started))
        .catch((re: Error) => this.#logger.warn(`scheduler_runs ${id}: ${re.message}`));
      throw e;
    }
  }

  async #record(tx: Parameters<Parameters<DbService['withQueue']>[1]>[0], id: string, status: 'ok' | 'error', error: string | null, ms: number): Promise<void> {
    await sql`
      insert into public.scheduler_runs (job, last_run_at, last_status, last_error, last_duration_ms)
      values (${id}, now(), ${status}, ${error}, ${ms})
      on conflict (job) do update set last_run_at = excluded.last_run_at, last_status = excluded.last_status,
        last_error = excluded.last_error, last_duration_ms = excluded.last_duration_ms`.execute(tx);
  }

  /** Overridable in tests. */
  now(): Date {
    return new Date();
  }

  /** Computes and stores next_run_at for every enabled schedule invoker that has none (invalid crons stay null). Returns rows set. */
  async #repairInvokers(tx: Parameters<Parameters<DbService['withQueue']>[1]>[0]): Promise<number> {
    let after: string | null = null;
    let set = 0;
    for (;;) {
      const page: { rows: { id: string; cron: string | null }[] } = await sql<{ id: string; cron: string | null }>`
        select id, cron from private.invokers_unscheduled(${after}::uuid, ${INVOKER_SWEEP_PAGE})`.execute(tx);
      for (const r of page.rows) {
        const next = r.cron === null ? null : nextInvokerRun(r.cron, this.now());
        if (next === null || r.cron === null) continue;
        const res = await sql<{ ok: boolean }>`
          select private.backfill_invoker_next_run(${r.id}::uuid, ${r.cron}, ${next.toISOString()}::timestamptz) as ok`.execute(tx);
        if (res.rows[0]?.ok) set++;
      }
      if (page.rows.length < INVOKER_SWEEP_PAGE) return set;
      after = page.rows[page.rows.length - 1].id;
    }
  }

  /**
   * `wb_queue_repair` (spec §6.9, without pgmq), three steps so no database transaction waits on Redis:
   * 1. (tx 1) candidates: `dispatched` rows older than REPAIR_STALE_SECONDS;
   * 2. (no tx) ask Redis for the state of each row's CURRENT generation's job, REDIS_CONCURRENCY at a time, each call bounded
   *    by REDIS_CALL_TIMEOUT_MS: waiting / delayed / active / prioritized / waiting-children is alive and left alone (never replay a
   *    live job); `completed` is a fence miss (logged only); `failed` / `unknown` (job gone after Redis loss, or a failed job nobody
   *    resolved) is replayed. A Redis error or timeout fails the tick and replays nothing (never a guess);
   * 3. (tx 2) `private.repair_outbox` for the replay set, fenced on (workspace, id, generation): a row consumed or replayed in
   *    between is not touched. Each repair counts one attempt, so a message whose job keeps vanishing dead-letters at maxAttempts.
   * The relay then re-adds the reset row under the new generation's jobId (it removes a stale failed / completed job with the
   * same id first). Records scheduler_runs in tx 2 (or tx 1 when there is nothing to do).
   */
  async #repairOutbox(started: number): Promise<number> {
    const page = await this.db.withQueue('scheduler:wb_queue_repair', async (tx) => {
      await sql`select set_config('statement_timeout', ${String(SCHEDULER_STATEMENT_TIMEOUT_MS)}, true)`.execute(tx);
      const r = await sql<{ workspace_id: string; id: string; generation: number; queue: string }>`
        select workspace_id::text workspace_id, id::text id, generation, queue
          from private.repair_outbox_candidates(${REPAIR_STALE_SECONDS}::int, ${REPAIR_BATCH}::int)`.execute(tx);
      if (r.rows.length === 0) await this.#record(tx, 'wb_queue_repair', 'ok', null, Date.now() - started);
      return r.rows;
    });
    if (page.length === 0) return 0;
    const t = this.transport;
    if (!t) throw new Error('wb_queue_repair: no BullMQ transport to ask Redis');
    const replay: typeof page = [];
    for (let i = 0; i < page.length; i += REDIS_CONCURRENCY) {
      const states = await Promise.all(page.slice(i, i + REDIS_CONCURRENCY).map(async (r) => ({ r, state: await withTimeout(t.jobState(r.queue, r.id, r.generation), REDIS_CALL_TIMEOUT_MS) })));
      for (const { r, state } of states) {
        if (state === 'failed' || state === 'unknown') replay.push(r);
        else if (state === 'completed') this.#logger.warn(`outbox ${r.id}-${r.generation} is dispatched but its job completed (fence miss)`);
      }
    }
    return this.db.withQueue('scheduler:wb_queue_repair:replay', async (tx) => {
      await sql`select set_config('statement_timeout', ${String(SCHEDULER_STATEMENT_TIMEOUT_MS)}, true)`.execute(tx);
      let n = 0;
      if (replay.length > 0) {
        const res = await sql<{ n: number }>`
          select private.repair_outbox(${REPAIR_STALE_SECONDS}::int, ${REPAIR_BATCH}::int,
            ${replay.map((r) => r.workspace_id)}::uuid[], ${replay.map((r) => r.id)}::uuid[], ${replay.map((r) => r.generation)}::int[]) as n`.execute(tx);
        n = res.rows[0]?.n ?? 0;
        if (n > 0) this.#logger.warn(`wb_queue_repair replayed ${n} outbox row(s)`);
      }
      await this.#record(tx, 'wb_queue_repair', 'ok', null, Date.now() - started);
      return n;
    });
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`redis call timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
