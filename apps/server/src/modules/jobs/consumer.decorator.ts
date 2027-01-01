import 'reflect-metadata';
import type { QueueMessage } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { FinishDead, FinishRetry } from './finish-retry';
import { DEFAULT_JOBS_CONFIG, type JobsConfig } from './jobs.config';
import { type QueueName, routeKind } from './queues';
import type { PerformContext, PreparedBase, Reconcile } from './three-phase';

// 02 §3 Jobs contract (C1/N-5), Track N Task 5. (Rev 7 H1, Task 13d: `QueueHandler` gains prepare/perform/finish and
// `handle` becomes optional; `JobContext` gains `keepMessage` for the EventBus, Task 13f.)

export interface JobContext {
  /** The job's own transaction: `withWorker(msg.workspaceId)`; rolled back when the handler throws. */
  tx: Transaction<DB>;
  /** Outbox message id as a string. */
  msgId: string;
  /** Delivery number, 1-based. */
  attempt: number;
  queue: QueueName;
  /** `job:<queue>:<msgId>` (also `wb.request_id` of the transaction). */
  requestId: string;
  /**
   * (Rev 7 H10, Task 13f; `handle` only) Commit the transaction but leave the message queued, visible again after
   * `delaySeconds` (the largest of several calls): the runner re-sends it as a fresh copy (new `msg_id`, `read_ct` 0)
   * and deletes the claimed one, no failure recorded. The EventBus uses it while a listener is to be retried.
   * Elsewhere (prepare, finish, onDead) it throws `keep_message_unsupported`.
   */
  keepMessage(delaySeconds: number): void;
  /**
   * Runs `fn` ONCE after THIS transaction (the phase's: handle, prepare, finish or onDead's dead-letter transaction)
   * commits, in registration order, outside the transaction and before the runner moves on (so before the job is
   * reported done). Dropped when the transaction rolls back (the handler throws and the message is retried, the claim was
   * lost) and, for an EventBus listener or `onDead`, when its savepoint rolls back. A throwing `fn` is logged and never fails
   * or retries the committed job. In-process and best-effort: a crash after the commit loses it. Same as
   * `afterCommit(ctx.tx, fn)` (`db/after-commit.ts`).
   */
  afterCommit(fn: () => void | Promise<void>): void;
}

/**
 * A handler implements either `handle` (single phase, one transaction) or all three of `prepare` / `perform` /
 * `finish` (Rev 7 H1: no external call inside a transaction; the driver is described in `three-phase.ts`).
 */
export interface QueueHandler<P extends PreparedBase = PreparedBase, R = unknown> {
  /** Handles one message inside `ctx.tx`; the return value (JSON, capped 64 KB) becomes `jobs.result`. */
  handle?(msg: QueueMessage, ctx: JobContext): Promise<unknown>;
  /** In `ctx.tx` (= `tx`), which locks the `jobs` row; `null` = nothing to do: the message is deleted, perform/finish skipped. */
  prepare?(tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext): Promise<P | null>;
  /** NO transaction open. Send `ctx.idempotencyKey` upstream; honour `ctx.signal`. */
  perform?(prepared: P, ctx: PerformContext): Promise<R>;
  /**
   * In a transaction fenced on `phase`/`attempt`; `Reconcile` → the action's `on_failure`. The return value becomes
   * `jobs.result`, except a `FinishRetry` (commit + recorded retry, Rev 7b F2) or a `FinishDead` (commit + dead).
   */
  finish?(tx: Transaction<DB>, result: R | Reconcile, msg: QueueMessage, ctx: JobContext): Promise<unknown | FinishRetry | FinishDead>;
  /** Runs (in the dead-letter transaction) when the message is dead-lettered. */
  onDead?(msg: QueueMessage, error: string, ctx: JobContext): Promise<void>;
}

export interface QueueConsumerOptions {
  kinds: string[];
  /**
   * Concurrent messages per workspace for this consumer, across every worker process (enforced in Redis by
   * `WorkspaceConcurrencyLimiter`; a delivery over the limit is delayed without spending an attempt). Default
   * `JOBS_CONFIG.perWorkspaceConcurrency` (2); a cluster can override it (`JOBS_PER_WORKSPACE_CONCURRENCY`, see `JobsConfig`).
   */
  perWorkspaceConcurrency?: number;
  /**
   * Three-phase only: how long `perform` may run before its `signal` is aborted. Default `visibilityTimeoutSeconds - 5`.
   * A long, idempotent perform (a report build) can raise it.
   */
  performTimeoutSeconds?: number;
}

const QUEUE_CONSUMER = Symbol('wb:queue-consumer');

interface ConsumerMetadata {
  queue: QueueName;
  opts: QueueConsumerOptions;
}

/** Marks a provider class as the handler of `opts.kinds` on `queue`; `JobsRunner` discovers it at bootstrap. */
export function QueueConsumer(queue: QueueName, opts: QueueConsumerOptions): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(QUEUE_CONSUMER, { queue, opts } satisfies ConsumerMetadata, target);
  };
}

/** The `@QueueConsumer` metadata of an instance's class, or undefined. */
export function consumerMetadataOf(instance: object): ConsumerMetadata | undefined {
  const ctor = (instance as { constructor?: unknown }).constructor;
  if (typeof ctor !== 'function') return undefined;
  return Reflect.getMetadata(QUEUE_CONSUMER, ctor) as ConsumerMetadata | undefined;
}

export interface ConsumerDefinition {
  queue: string;
  opts: QueueConsumerOptions;
  handler: QueueHandler;
}

export interface RegisteredConsumer {
  queue: QueueName;
  kinds: string[];
  perWorkspaceConcurrency: number;
  /** `QueueConsumerOptions.performTimeoutSeconds`; null = the default (`visibilityTimeoutSeconds - 5`). */
  performTimeoutSeconds: number | null;
  handler: QueueHandler;
  /** (Task 13d) prepare/perform/finish rather than handle. */
  threePhase: boolean;
}

/** Queue names end up in SQL identifiers (BullMQ queue names): only these are accepted, and only from `JOBS_CONFIG`. */
export const QUEUE_NAME_PATTERN = /^[a-z][a-z0-9_]{1,40}$/;

export function assertQueueName(name: string): void {
  if (!QUEUE_NAME_PATTERN.test(name)) throw new Error(`invalid_queue_name: ${JSON.stringify(name)}`);
}

/**
 * Validates the consumers found at bootstrap against `config` and returns them with resolved options:
 * - every queue name in `config.routes` / `config.dlqOf` and every consumer queue matches `QUEUE_NAME_PATTERN`;
 * - every kind is routed (`unknown_kind: <kind>`) to the consumer's own queue (`misrouted_consumer: …`);
 * - the queue has a dead-letter queue (`no_dlq: <queue>`);
 * - the handler has `handle` XOR all of `prepare`/`perform`/`finish` (Task 13d), at least one kind and a positive integer `perWorkspaceConcurrency` (`invalid_consumer: …`);
 * - exactly one handler per (queue, kind) (`duplicate_consumer: <queue>/<kind>`).
 */
export function buildRegistry(
  defs: ConsumerDefinition[],
  config: Pick<JobsConfig, 'routes' | 'dlqOf' | 'perWorkspaceConcurrency'> & Partial<Pick<JobsConfig, 'perWorkspaceConcurrencyOverrides'>> = DEFAULT_JOBS_CONFIG,
): RegisteredConsumer[] {
  for (const q of Object.values(config.routes)) assertQueueName(q);
  for (const [q, dlq] of Object.entries(config.dlqOf)) {
    assertQueueName(q);
    assertQueueName(dlq);
  }

  const overrides = config.perWorkspaceConcurrencyOverrides ?? {};
  const seen = new Set<string>();
  const registry = defs.map(({ queue, opts, handler }) => {
    assertQueueName(queue);
    if (!Object.hasOwn(config.dlqOf, queue)) throw new Error(`no_dlq: ${queue}`);
    const kinds = opts?.kinds ?? [];
    if (!Array.isArray(kinds) || kinds.length === 0) throw new Error(`invalid_consumer: ${queue} (no kinds)`);
    const threePhase = phasesOf(handler);
    if (threePhase === null) {
      throw new Error(`invalid_consumer: ${queue}/${kinds[0]} (implement handle, or all of prepare/perform/finish, not both)`);
    }
    // `<queue>/<kind>` is an explicit override of one consumer; a queue-wide one only lowers a consumer that declares its own value
    // (a "one at a time" consumer must not be raised by `{"wb_maintenance":4}`) and sets those that declare none
    const kindOverride = kinds.map((k) => overrides[`${queue}/${k}`]).find((v) => v !== undefined);
    const queueOverride = overrides[queue];
    const declared = opts.perWorkspaceConcurrency;
    const perWorkspaceConcurrency =
      kindOverride ?? (queueOverride !== undefined && declared !== undefined ? Math.min(queueOverride, declared) : queueOverride) ?? declared ?? config.perWorkspaceConcurrency;
    if (!Number.isInteger(perWorkspaceConcurrency) || perWorkspaceConcurrency < 1) {
      throw new Error(`invalid_consumer: ${queue} (perWorkspaceConcurrency ${perWorkspaceConcurrency})`);
    }
    const performTimeoutSeconds = opts.performTimeoutSeconds ?? null;
    if (performTimeoutSeconds !== null && (!Number.isInteger(performTimeoutSeconds) || performTimeoutSeconds < 1)) {
      throw new Error(`invalid_consumer: ${queue} (performTimeoutSeconds ${performTimeoutSeconds})`);
    }
    for (const kind of kinds) {
      const routed = routeKind(config.routes, kind);
      if (routed !== queue) throw new Error(`misrouted_consumer: ${queue}/${kind} (the kind is routed to ${routed})`);
      const key = `${queue}/${kind}`;
      if (seen.has(key)) throw new Error(`duplicate_consumer: ${key}`);
      seen.add(key);
    }
    return { queue: queue as QueueName, kinds: [...kinds], perWorkspaceConcurrency, performTimeoutSeconds, handler, threePhase };
  });
  // a typo in a cluster override must not silently leave a queue unlimited: unknown keys refuse to boot
  const queues = new Set(registry.map((c) => c.queue as string));
  for (const key of Object.keys(overrides)) {
    if (key === 'default' || queues.has(key) || seen.has(key)) continue;
    throw new Error(`invalid_concurrency_override: ${key} (allowed: default, a queue with a consumer, or <queue>/<kind> of a consumer)`);
  }
  return registry;
}

/** false = single phase (`handle` only), true = three phases (all of prepare/perform/finish, no handle), null = invalid. */
function phasesOf(handler: QueueHandler | undefined): boolean | null {
  if (!handler) return null;
  const has = (k: 'handle' | 'prepare' | 'perform' | 'finish') => typeof handler[k] === 'function';
  const phases = [has('prepare'), has('perform'), has('finish')];
  if (has('handle')) return phases.some(Boolean) ? null : false;
  return phases.every(Boolean) ? true : null;
}
