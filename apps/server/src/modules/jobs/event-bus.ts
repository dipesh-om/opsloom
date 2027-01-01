import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { afterCommitMark, afterCommitRollbackTo } from '../../db/after-commit';
import type { DB } from '../../db/schema.generated';
import { type JobContext, QueueConsumer, type QueueHandler } from './consumer.decorator';
import { DeadJobError } from './dead-job.error';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from './jobs.config';
import { type DeadLetter, retryDelaySeconds } from './jobs.runner';
import { DLQ_OF, QUEUE_OF_KIND } from './queues';
import { BullmqTransport } from './bullmq-transport';
import { RetryLaterError } from './retry-later.error';

export type EventListener = (msg: QueueMessage, ctx: JobContext) => Promise<void>;

export interface SubscribeOptions {
  /**
   * Stable `event_deliveries` ledger name (Rev 7 H10, 02 §3 EventBus): D `engine.initiators`, P `collab.follows` /
   * `collab.purge`. Unique per kind. Default `<kind>#<registration index>` (with a warning: renumbering the
   * registrations of a kind would orphan its ledger rows).
   */
  subscriber?: string;
}

/** What `dispatch` left behind: listeners that failed this time (retried alone) and those dead-lettered this time. */
export interface DispatchResult {
  failed: string[];
  dead: string[];
}

/** A listener's `DeadLetter` (02 §3 Jobs) carries its subscriber name (for the documented replay). */
export interface ListenerDeadLetter extends DeadLetter {
  subscriber: string;
}

type DeliveryStatus = 'pending' | 'done' | 'failed' | 'dead';
export interface DeliveryRow {
  status: DeliveryStatus;
  attempts: number;
}

/**
 * The `event_deliveries` ledger and the listener savepoint, all in the job's transaction. A seam so the dispatch
 * rules are unit-tested without a database (`SqlDeliveryStore` is the one used in the app).
 */
export interface DeliveryStore {
  /**
   * Ensures a row (`pending`, 0 attempts) per subscriber for `(ws, key)` and returns them, row-locked, so two
   * deliveries of the same key (a duplicate copy) run one after the other and the second sees the first's outcome.
   */
  load(tx: Transaction<DB>, ws: string, key: string, subscribers: string[]): Promise<Map<string, DeliveryRow>>;
  savepoint(tx: Transaction<DB>): Promise<void>;
  release(tx: Transaction<DB>): Promise<void>;
  rollback(tx: Transaction<DB>): Promise<void>;
  record(tx: Transaction<DB>, ws: string, key: string, subscriber: string, row: DeliveryRow, lastError: string | null): Promise<void>;
  deadLetter(tx: Transaction<DB>, dlq: string, dead: ListenerDeadLetter): Promise<void>;
}

/** Optional override of the ledger (unit tests); the app uses `SqlDeliveryStore`. */
const EVENT_DELIVERY_STORE = Symbol('EVENT_DELIVERY_STORE');

const SAVEPOINT = sql.raw('wb_listener');

export class SqlDeliveryStore implements DeliveryStore {
  constructor(private readonly transport: BullmqTransport) {}

  async load(tx: Transaction<DB>, ws: string, key: string, subscribers: string[]): Promise<Map<string, DeliveryRow>> {
    const sorted = [...subscribers].sort(); // one lock order for every delivery of the key
    await sql`
      insert into public.event_deliveries (workspace_id, idempotency_key, subscriber)
      select ${ws}::uuid, ${key}, s from unnest(${sorted}::text[]) s
      order by s
      on conflict do nothing`.execute(tx);
    const r = await sql<{ subscriber: string; status: DeliveryStatus; attempts: number }>`
      select subscriber, status, attempts from public.event_deliveries
      where workspace_id = ${ws}::uuid and idempotency_key = ${key} and subscriber = any(${sorted}::text[])
      order by subscriber
      for update`.execute(tx);
    return new Map(r.rows.map((row) => [row.subscriber, { status: row.status, attempts: row.attempts }]));
  }

  async savepoint(tx: Transaction<DB>): Promise<void> {
    await sql`savepoint ${SAVEPOINT}`.execute(tx);
  }

  async release(tx: Transaction<DB>): Promise<void> {
    await sql`release savepoint ${SAVEPOINT}`.execute(tx);
  }

  async rollback(tx: Transaction<DB>): Promise<void> {
    await sql`rollback to savepoint ${SAVEPOINT}`.execute(tx);
    await sql`release savepoint ${SAVEPOINT}`.execute(tx);
  }

  async record(tx: Transaction<DB>, ws: string, key: string, subscriber: string, row: DeliveryRow, lastError: string | null): Promise<void> {
    await sql`
      update public.event_deliveries set status = ${row.status}, attempts = ${row.attempts}::int, last_error = ${lastError}
      where workspace_id = ${ws}::uuid and idempotency_key = ${key} and subscriber = ${subscriber}`.execute(tx);
  }

  async deadLetter(tx: Transaction<DB>, dlq: string, dead: ListenerDeadLetter): Promise<void> {
    await this.transport.deadLetter(tx, dlq, dead);
  }
}

/** `event_deliveries.last_error` limit (as `jobs.last_error`). */
const MAX_ERROR_CHARS = 2000;
const errorText = (err: unknown): string => (err instanceof Error ? err.message || err.name : String(err)).slice(0, MAX_ERROR_CHARS);

interface Registration {
  subscriber: string;
  listener: EventListener;
}

/**
 * In-process fan-out of queue messages (C1/N-5, 02 §3 EventBus). N owns it so subscribers (D, P) do not depend on
 * each other: they `subscribe` in `onModuleInit` — before any message can be claimed — and the single `wb_events`
 * consumer (and A's purge handlers on `wb_maintenance`) call `dispatch`.
 *
 * (Rev 7 H10, key Rev 7b F9; Task 13f) Each listener runs in its own savepoint of the job's transaction and is
 * recorded in `event_deliveries (workspace_id, idempotency_key, subscriber)` — keyed on `msg.idempotencyKey`, never on
 * the outbox message id (a re-send, `reconcile_jobs` or a DLQ replay gets a new one). A failing listener rolls back only
 * its own writes and is retried alone; one that failed `maxAttempts` times is dead-lettered alone.
 */
@Injectable()
export class EventBus {
  readonly #logger = new Logger('EventBus');
  readonly #listeners = new Map<string, Registration[]>();
  readonly #config: Pick<JobsConfig, 'maxAttempts' | 'dlqOf'>;
  readonly #store: DeliveryStore;

  constructor(
    transport: BullmqTransport,
    @Optional() @Inject(JOBS_CONFIG) config?: JobsConfig,
    @Optional() @Inject(EVENT_DELIVERY_STORE) store?: DeliveryStore,
  ) {
    // the config object itself (not a copy): tests change maxAttempts on the provided value
    this.#config = config ?? DEFAULT_JOBS_CONFIG;
    this.#store = store ?? new SqlDeliveryStore(transport);
  }

  /** Throws `duplicate_subscriber: <kind>/<name>` when `kind` already has a listener of that name. */
  subscribe(kind: string, listener: EventListener, opts: SubscribeOptions = {}): void {
    const list = this.#listeners.get(kind) ?? [];
    const subscriber = opts.subscriber ?? `${kind}#${list.length}`;
    if (list.some((r) => r.subscriber === subscriber)) throw new Error(`duplicate_subscriber: ${kind}/${subscriber}`);
    if (opts.subscriber === undefined) {
      this.#logger.warn(`a ${kind} listener has no subscriber name; its event_deliveries rows use "${subscriber}"`);
    }
    list.push({ subscriber, listener });
    this.#listeners.set(kind, list);
  }

  /**
   * Runs the listeners of `msg.kind` in registration order inside the job's transaction (`ctx.tx`), each once per
   * `msg.idempotencyKey`:
   * - a listener whose row is `done` or `dead` is skipped;
   * - otherwise it runs under `savepoint wb_listener`: success → released, row `done`; a throw → rolled back to the
   *   savepoint, row `failed` with `attempts + 1` and `last_error`; at `attempts >= maxAttempts` (or a
   *   `DeadJobError`) → row `dead` and a `DeadLetter` with its `subscriber` sent to the queue's DLQ, for it alone;
   * - a `RetryLaterError` with `countsAsAttempt: false` (a capacity pause) → rolled back, the row keeps its status
   *   and attempts.
   * While any listener failed or paused, `ctx.keepMessage(delay)` keeps the message (the largest
   * `retryDelaySeconds(error, attempts)` among them: full-jitter backoff, max'd with a `RetryLaterError` delay), so the
   * next delivery re-runs only those; otherwise the runner deletes the message. Errors outside a listener (the
   * ledger's own SQL) propagate and fail the whole delivery.
   */
  async dispatch(msg: QueueMessage, ctx: JobContext): Promise<DispatchResult> {
    const result: DispatchResult = { failed: [], dead: [] };
    const registrations = [...(this.#listeners.get(msg.kind) ?? [])];
    if (registrations.length === 0) return result;
    const { tx } = ctx;
    const ws = msg.workspaceId;
    const key = msg.idempotencyKey;
    const rows = await this.#store.load(
      tx,
      ws,
      key,
      registrations.map((r) => r.subscriber),
    );
    const kept: { delay: number | null } = { delay: null };
    const keep = (seconds: number) => {
      kept.delay = Math.max(kept.delay ?? 0, seconds);
    };

    for (const { subscriber, listener } of registrations) {
      const row = rows.get(subscriber) ?? { status: 'pending', attempts: 0 };
      if (row.status === 'done' || row.status === 'dead') continue;
      await this.#store.savepoint(tx);
      const mark = afterCommitMark(tx);
      try {
        await listener(msg, ctx);
      } catch (err) {
        await this.#store.rollback(tx);
        afterCommitRollbackTo(tx, mark); // a failed listener's afterCommit callbacks die with its writes
        const error = errorText(err);
        if (err instanceof RetryLaterError && !err.countsAsAttempt) {
          await this.#store.record(tx, ws, key, subscriber, row, error);
          keep(retryDelaySeconds(err, row.attempts));
          continue;
        }
        const attempts = row.attempts + 1;
        const reason = err instanceof DeadJobError ? 'dead_job' : attempts >= this.#config.maxAttempts ? 'max_attempts' : null;
        if (reason) {
          await this.#store.record(tx, ws, key, subscriber, { status: 'dead', attempts }, error);
          const dead: ListenerDeadLetter = {
            queue: ctx.queue,
            message: msg,
            error,
            attempts,
            deadAt: new Date().toISOString(),
            reason,
            subscriber,
          };
          await this.#store.deadLetter(tx, this.#config.dlqOf[ctx.queue] ?? DLQ_OF.wb_events, dead);
          this.#logger.warn(`${ctx.requestId}: ${msg.kind} listener ${subscriber} dead-lettered (${reason}): ${error}`);
          result.dead.push(subscriber);
        } else {
          await this.#store.record(tx, ws, key, subscriber, { status: 'failed', attempts }, error);
          keep(retryDelaySeconds(err, attempts));
          result.failed.push(subscriber);
        }
        continue;
      }
      await this.#store.release(tx);
      await this.#store.record(tx, ws, key, subscriber, { status: 'done', attempts: row.attempts }, null);
    }

    if (kept.delay !== null) ctx.keepMessage(kept.delay);
    return result;
  }
}

const WB_EVENTS_KINDS = Object.entries(QUEUE_OF_KIND)
  .filter(([, queue]) => queue === 'wb_events')
  .map(([kind]) => kind);

/**
 * The single `wb_events` consumer ("exactly one handler per (queue, kind)"): it only dispatches to the EventBus
 * (which keeps the message via `ctx.keepMessage` while a listener is to be retried).
 */
@QueueConsumer('wb_events', { kinds: WB_EVENTS_KINDS })
@Injectable()
export class WbEventsConsumer implements QueueHandler {
  static readonly kinds: readonly string[] = WB_EVENTS_KINDS;
  readonly #logger = new Logger('WbEventsConsumer');

  constructor(private readonly bus: EventBus) {}

  handle(msg: QueueMessage, ctx: JobContext): Promise<DispatchResult> {
    return this.bus.dispatch(msg, ctx);
  }

  async onDead(msg: QueueMessage, error: string): Promise<void> {
    this.#logger.warn(`wb_events message ${msg.kind} ${msg.idempotencyKey} dead-lettered: ${error}`);
  }
}
