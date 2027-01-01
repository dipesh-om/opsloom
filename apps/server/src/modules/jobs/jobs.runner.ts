import { type BeforeApplicationShutdown, Inject, Injectable, Logger, type OnApplicationBootstrap, Optional } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { isUuid, type QueueMessage, QueueMessageSchema, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { ENV, type Env } from '../../config/env';
import { afterCommit, afterCommitMark, afterCommitRollbackTo } from '../../db/after-commit';
import { DbService } from '../../db/db.service';
import { adoptTrace, traceFromMessage } from '../../db/trace-binding';
import type { DB } from '../../db/schema.generated';
import { type JobOutcome, MetricsService } from '../health/metrics.service';
import { backoffSeconds } from './backoff';
import {
  assertQueueName,
  buildRegistry,
  type ConsumerDefinition,
  consumerMetadataOf,
  type JobContext,
  type QueueHandler,
  type RegisteredConsumer,
} from './consumer.decorator';
import { DeadJobError } from './dead-job.error';
import { isFinishDead, isFinishRetry } from './finish-retry';
import { JOBS_CONFIG, type JobsConfig } from './jobs.config';
import { type ClaimedMessage, type MessageRef, BullmqTransport } from './bullmq-transport';
import type { QueueName } from './queues';
import { RetryLaterError } from './retry-later.error';
import {
  decidePrepare,
  isReconcile,
  isTransientDbError,
  type JobPhase,
  PerformTimeoutError,
  performWithDeadline,
  type PreparedBase,
  type ReconcileReason,
} from './three-phase';

/** A message moved to its queue's DLQ (02 §3 Jobs). `attempts` is the failure count. */
export interface DeadLetter {
  queue: QueueName;
  message: QueueMessage;
  error: string;
  attempts: number;
  deadAt: string;
  /** Rev 7b F8; a `FinishDead` (Rev 7b) carries its own reason, e.g. `permanent`, `reconcile_failed`. */
  reason?: 'max_attempts' | 'max_age' | 'dead_job' | 'permanent' | 'reconcile_failed' | (string & {});
}

/**
 * Optional seam for job status pushes: Task 7 binds `RealtimeService` here (`{provide: JOB_NOTIFIER, useExisting:
 * RealtimeService}`), after which the runner calls `notifyJob(ws, jobId)` after every ledger commit.
 */
export const JOB_NOTIFIER = Symbol('JOB_NOTIFIER');
export interface JobNotifier {
  /** (Rev 7 H3, Task 13h) `lsn` is the committing transaction's `DbService.lastCommitLsn()`, or `null`. */
  notifyJob(workspaceId: string, jobId: string, lsn?: string | null): Promise<void>;
}

/** Test-only seams of the runner (never set in production code). */
export interface JobsRunnerTestHooks {
  /**
   * Three-phase deliveries: runs after perform, before the finish transaction. A throw abandons the delivery as if
   * the worker process died there — nothing is recorded, the message reappears after its visibility timeout.
   */
  beforeFinish?: (msg: QueueMessage) => Promise<void>;
}

/** `jobs.last_error` limit. */
const MAX_ERROR_CHARS = 2000;
/** `jobs.result` limit (bytes of JSON). */
const MAX_RESULT_BYTES = 64 * 1024;
const PG_INT_MAX = 2_147_483_647;
/**
 * Extra deliveries past `maxAttempts` during which a throwing `onDead` rolls the dead-letter transaction back (so a
 * transient failure is retried after the visibility timeout); after that the message is dead-lettered anyway, with
 * `onDead`'s writes rolled back to a savepoint, so a broken `onDead` cannot keep a message cycling forever.
 */
const ON_DEAD_EXTRA_DELIVERIES = 3;

/**
 * The claim this delivery was made under is gone: the message was deleted, or re-claimed by another worker after its
 * visibility timeout ran out (`read_ct` moved on). The delivery's writes roll back and nothing is recorded.
 */
class ClaimLostError extends Error {
  constructor() {
    super('claim_lost');
    this.name = 'ClaimLostError';
  }
}

// workspaceId becomes a uuid claim / key: refuse a non-uuid here (dead-letter), not as a database cast error.
const ClaimedMessageSchema = QueueMessageSchema.extend({ workspaceId: z.guid() });

type ClaimedRow = ClaimedMessage;

/**
 * The claim this delivery runs under: the message id, its claim token (`claim`: the fence; the outbox `generation`), how often the
 * message has been delivered (`deliveries`: redelivery limits and `ctx.attempt`), request id, ledger row.
 */
interface Delivery {
  msgId: string;
  workspaceId: string;
  claim: number;
  deliveries: number;
  requestId: string;
  jobId: string | null;
}

/**
 * Where a three-phase delivery goes after its prepare transaction (Task 13d). `ledgerAttempt` is the `jobs.attempt`
 * prepare committed (finish's fencing token), or null for a message without a `jobs` row (fenced on `read_ct`).
 */
type PrepareStep =
  | { kind: 'ack' }
  | { kind: 'perform'; prepared: PreparedBase; ledgerAttempt: number | null }
  | { kind: 'reconcile'; reason: ReconcileReason; ledgerAttempt: number | null };

/** Transient errors in the finish transaction are retried in-process this many times, result kept in memory. */
const FINISH_RETRIES = 3;
/** Cap on the (full-jitter) wait between finish retries. */
const FINISH_RETRY_MAX_MS = 2_000;
/** perform is aborted this long before the visibility timeout. */
const PERFORM_DEADLINE_MARGIN_SECONDS = 5;
/** After the abort, perform gets this long to settle with its own outcome before it is abandoned. */
const PERFORM_ABORT_GRACE_MS = 2_000;

/** What `#recordFailure` options change: `phase` (three-phase deliveries), a forced dead reason (`FinishDead`). */
interface FailureOptions {
  phase?: Extract<JobPhase, 'failed'>;
  deadReason?: string;
  /** Default true; false = a `FinishDead` with `runOnFailure: false` (no `onDead`). */
  runOnDead?: boolean;
  /**
   * The finish transaction of a ledger job whose claim moved on (another worker re-claimed the message after its vt,
   * or it is gone): a retry is scheduled on a fresh copy (the claimed one deleted), so the re-claiming delivery's
   * prepare loses its claim instead of running the retry at once, ignoring its delay.
   */
  resendCopy?: boolean;
  /**
   * The finish transaction (whose integration_calls and breaker writes an `onDead` failure must not roll back): run
   * `onDead` in this transaction under the `wb_on_dead` savepoint, so a success commits atomically with the
   * dead-lettering; a throw rolls back only `onDead`'s writes and `#recordFailure` reports it as pending, and the
   * caller retries it after the transaction commits (`#onDeadAfterCommit`).
   */
  onDeadInFinish?: boolean;
  /** Overrides the "past the extra deliveries" rule for a throwing `onDead` (see `#onDead`): true = never rethrow. */
  onDeadFinal?: boolean;
}

/** `onDead` threw inside the dead-letter transaction, which the throw rolled back. */
class OnDeadError extends Error {
  constructor(readonly original: unknown) {
    super(`on_dead_failed: ${errorText(original)}`);
    this.name = 'OnDeadError';
  }
}
/** Waits between the in-process attempts to run a throwing `onDead` (a dead-letter step retried without the handler). */
const ON_DEAD_RETRY_BASE_MS = 100;

/**
 * A delivery of a message copy whose earlier deliveries never reported back (their worker died mid-handler) and that
 * is past the job's max attempts: dead-lettered without running the handler again.
 */
class RedeliveredPastMaxError extends Error {
  constructor() {
    super('max_attempts_exceeded');
    this.name = 'RedeliveredPastMaxError';
  }
}

/**
 * The retry delay after failure number `failures` (Rev 7 H7, 02 §3 Jobs): the full-jitter `backoffSeconds(failures)`,
 * max'd with a thrown `RetryLaterError`'s `delaySeconds` (an upstream `Retry-After`, a breaker's open window), or
 * exactly `delaySeconds` with `replaceBackoff`. For a pause (`countsAsAttempt: false`) `failures` is the count so far.
 */
export function retryDelaySeconds(err: unknown, failures: number, rand: () => number = Math.random): number {
  const backoff = backoffSeconds(failures, rand);
  const seconds = err instanceof RetryLaterError ? (err.replaceBackoff ? err.delaySeconds : Math.max(backoff, err.delaySeconds)) : backoff;
  return Math.min(PG_INT_MAX, Math.max(0, Math.ceil(seconds)));
}

/** A thrown `RetryLaterError` that must not consume an attempt (capacity pause, open breaker). */
const isPause = (err: unknown): err is RetryLaterError => err instanceof RetryLaterError && !err.countsAsAttempt;

/** `JobContext.keepMessage` outside `handle` (Task 13f): only a single-phase handler can keep its message. */
const keepUnsupported = (): void => {
  throw new Error('keep_message_unsupported');
};

/** The `JobContext` of one delivery in `tx`; `afterCommit` registers on `tx`, so it runs when THAT transaction commits. */
function jobContext(tx: Transaction<DB>, at: { msgId: string; deliveries: number; requestId: string }, queue: QueueName, keepMessage: (delaySeconds: number) => void): JobContext {
  return {
    tx,
    msgId: at.msgId,
    attempt: at.deliveries,
    queue,
    requestId: at.requestId,
    keepMessage,
    afterCommit: (fn) => {
      // every job transaction is a DbService one; a raw transaction would silently lose the callback
      if (!afterCommit(tx, fn)) throw new Error('afterCommit_unsupported');
    },
  };
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message || err.name : String(err);
  return text.slice(0, MAX_ERROR_CHARS);
}

/** The handler's return value as `jobs.result` JSON: `null` for undefined, a marker when too large or not JSON. */
export function resultJson(value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value === undefined ? null : value);
  } catch {
    return JSON.stringify({ unserializable: true });
  }
  if (json === undefined) return 'null';
  const bytes = Buffer.byteLength(json);
  return bytes > MAX_RESULT_BYTES ? JSON.stringify({ truncated: true, bytes }) : json;
}

/** The workspace id of a claimed body that failed validation ('' when it has none). */
function invalidWorkspace(body: unknown): string {
  const ws = (body as { workspaceId?: unknown } | null)?.workspaceId;
  return typeof ws === 'string' ? ws : '';
}

/**
 * The consumer side of the job framework (C1/N-5, 02 §3 Jobs; Track N Task 5). The `BullmqRunner` polls BullMQ and
 * calls `deliver`; fairness is the relay's cap per (workspace, queue) and backpressure counts the outbox (spec §6.5).
 *
 * Processing one message is ONE `withWorker(msg.workspaceId)` transaction: `handle` → the ack → `jobs` ledger `done`.
 * When the handler throws, that transaction rolls back (no half-applied job) and a second `withWorker` transaction
 * records the failure: dead-letter (`DeadJobError`, or failures ≥ max attempts, or no consumer for the kind) → DLQ +
 * delete + ledger `dead` + `onDead`; a pause (`RetryLaterError` with `countsAsAttempt: false`) → a fresh copy re-sent
 * after its delay, the claimed one deleted, no attempt consumed; otherwise a retry in place after the retry delay
 * (`retryDelaySeconds`: full jitter, Rev 7 H7) + ledger `failed`. Failures are `jobs.attempts` vs `jobs.max_attempts`
 * for a ledger job, else the copy's deliveries vs `JOBS_CONFIG.maxAttempts`.
 * Both transactions are fenced on the delivery's generation: when the message was re-claimed or is already gone, the
 * delivery rolls back and records nothing. A copy delivered more often than the max attempts (earlier deliveries died
 * mid-handler) is dead-lettered without running the handler.
 */
@Injectable()
export class JobsRunner implements OnApplicationBootstrap, BeforeApplicationShutdown {
  readonly #logger = new Logger('JobsRunner');
  #registry: RegisteredConsumer[] | null = null;
  readonly #byKind = new Map<string, RegisteredConsumer>();
  /** Test-only seams (`JobsRunnerTestHooks`). */
  readonly testHooks: JobsRunnerTestHooks = {};

  constructor(
    private readonly db: DbService,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
    @Inject(ENV) private readonly env: Env,
    private readonly discovery: DiscoveryService,
    // (Q2) every queue operation goes through the transport
    private readonly transport: BullmqTransport,
    @Optional() @Inject(JOB_NOTIFIER) private readonly notifier?: JobNotifier,
    // (Task 12) wb_jobs_total{queue,kind,outcome}; HealthModule is global, absent only in hand-built runners
    @Optional() private readonly metrics?: MetricsService,
  ) {
  }

  onApplicationBootstrap(): void {
    this.#consumers(); // a duplicate or misrouted consumer fails bootstrap
  }

  /** (Runs before DbModule ends the pool in onApplicationShutdown.) */
  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  /** Nothing to wait for: deliveries run inside BullMQ's Worker (`BullmqRunner.stop`). */
  async stop(): Promise<void> {}

  consumerQueues(): QueueName[] {
    return [...new Set(this.#consumers().map((c) => c.queue))] as QueueName[];
  }

  /** The consumer of `kind` on `queue`: its Redis slot key part (its first kind) and its per-workspace limit; null = none registered. */
  concurrencyOf(queue: QueueName, kind: string): { consumer: string; limit: number } | null {
    this.#consumers();
    const c = this.#byKind.get(`${queue}/${kind}`);
    return c ? { consumer: c.kinds[0], limit: c.perWorkspaceConcurrency } : null;
  }

  /** Effective limit of every consumer, for the boot log. */
  concurrencyTable(): { queue: string; kinds: string[]; limit: number }[] {
    return this.#consumers().map((c) => ({ queue: c.queue, kinds: c.kinds, limit: c.perWorkspaceConcurrency }));
  }

  /**
   * (Q3) One delivery handed over by a BullMQ Worker: today's dispatch and three-phase code, unchanged. `row.claim` is the
   * outbox generation (the fence token), `row.deliveries` how often this message was delivered. No lease (fairness under
   * BullMQ is the relay's cap). Failures that the framework records (retry, pause, dead) resolve; only an unexpected
   * error propagates.
   */
  async deliver(queue: QueueName, row: ClaimedMessage): Promise<void> {
    this.#consumers();
    assertQueueName(queue);
    await this.#process(queue, row);
  }

  #knownQueues(): Set<string> {
    return new Set([...Object.values(this.config.routes), ...Object.keys(this.config.dlqOf)]);
  }

  #consumers(): RegisteredConsumer[] {
    if (this.#registry) return this.#registry;
    const defs: ConsumerDefinition[] = [];
    const seen = new Set<object>();
    for (const wrapper of this.discovery.getProviders()) {
      const instance: unknown = wrapper.instance;
      if (!wrapper.isDependencyTreeStatic() || !instance || typeof instance !== 'object' || seen.has(instance)) continue;
      const meta = consumerMetadataOf(instance);
      if (!meta) continue;
      seen.add(instance); // the same value can be registered under two modules (test overrides)
      defs.push({ queue: meta.queue, opts: meta.opts, handler: instance as QueueHandler });
    }
    const registry = buildRegistry(defs, this.config);
    for (const c of registry) for (const kind of c.kinds) this.#byKind.set(`${c.queue}/${kind}`, c);
    this.#registry = registry;
    return registry;
  }

  /** `withWorker` for a message's workspace, bound to the trace its envelope carries (so the handler's sends inherit it). */
  #worker<T>(msg: QueueMessage, requestId: string, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    const t = traceFromMessage(msg);
    if (!t || !isUuid(msg.jobId)) return this.db.withWorker(msg.workspaceId, requestId, fn, { trace: t });
    return this.db.withWorker(msg.workspaceId, requestId, async (tx) => {
      // jobs.trace_id is the source of truth; the job is the parent of what its handler creates only if it has a ledger row
      // (a row event's jobId is a bare uuid with no row: its children hang off the event the envelope names)
      const row = (await sql<{ trace_id: string | null }>`select trace_id from public.jobs where workspace_id = ${msg.workspaceId}::uuid and id = ${msg.jobId}::uuid`.execute(tx)).rows[0];
      if (row) await adoptTrace(tx, { traceId: row.trace_id ?? t.traceId, causedBy: { kind: 'job', id: msg.jobId } });
      return fn(tx);
    }, { trace: t });
  }

  async #process(queue: QueueName, row: ClaimedRow): Promise<void> {
    const msgId = row.msgId;
    const requestId = `job:${queue}:${msgId}`;

    const parsed = ClaimedMessageSchema.safeParse(row.message);
    if (!parsed.success) {
      await this.#deadLetterInvalid(queue, row, requestId);
      return;
    }
    const msg = parsed.data;
    const jobId = isUuid(msg.jobId) ? msg.jobId : null; // messages without a ledger row skip the bookkeeping
    const { claim, deliveries } = row;
    const at: Delivery = { msgId, workspaceId: msg.workspaceId, claim, deliveries, requestId, jobId };
    const consumer = this.#byKind.get(`${queue}/${msg.kind}`);
    if (!consumer) {
      await this.#fail(queue, msg, at, new Error('no_consumer'), null);
      return;
    }
    if (!jobId && deliveries > this.config.maxAttempts) {
      // earlier deliveries never reached the failure path (the worker died mid-handler): a message that crashes its
      // worker would otherwise be redelivered forever, so it is dead-lettered without running the handler again
      await this.#fail(queue, msg, at, new RedeliveredPastMaxError(), consumer);
      return;
    }
    if (consumer.threePhase) {
      await this.#processPhases(queue, msg, at, consumer);
      return;
    }

    let failure: { err: unknown } | null = null;
    let keptMessage = false;
    try {
      await this.#worker(msg, requestId, async (tx) => {
        // the same guard for a ledger job, against its own max_attempts. read_ct counts the deliveries of THIS copy
        // (a pause re-sends a fresh copy), each either a recorded failure or one that never reported back; a first
        // delivery cannot be past any limit, so only redeliveries read the row
        if (jobId && deliveries > 1 && deliveries > (await this.#ledgerLimits(tx, msg.workspaceId, jobId, false)).maxAttempts) {
          throw new RedeliveredPastMaxError();
        }
        // (Task 13f) keepMessage: the largest delay asked for; applied after the handler, in this transaction
        const kept: { delay: number | null } = { delay: null };
        const keepMessage = (delaySeconds: number): void => {
          const d = Number.isFinite(delaySeconds) ? Math.min(PG_INT_MAX, Math.max(0, Math.ceil(delaySeconds))) : 0;
          kept.delay = Math.max(kept.delay ?? 0, d);
        };
        const ctx = jobContext(tx, at, queue, keepMessage);
        const result = await consumer.handler.handle!(msg, ctx);
        // fenced on this delivery's claim: if another worker re-claimed the message (our vt ran out) or already
        // finished it, this delivery's writes roll back instead of applying the job twice
        if (!(await this.transport.ack(tx, { queue, msgId, workspaceId: msg.workspaceId, claim }))) throw new ClaimLostError();
        keptMessage = kept.delay !== null;
        if (kept.delay !== null) {
          // kept (EventBus partial failure): a fresh copy (read_ct 0, so the retries do not count as crashed
          // deliveries) replaces the claimed one in this transaction; the queue never looks empty, so its queue_ready
          // flag stays as it is. No failure is recorded on the jobs row.
          await this.transport.send(tx, queue, msg, kept.delay);
          if (jobId) {
            await sql`
              update public.jobs set run_after = now() + make_interval(secs => ${kept.delay}::double precision)
              where workspace_id = ${msg.workspaceId}::uuid and id = ${jobId}::uuid`.execute(tx);
          }
        } else if (jobId) {
          await sql`
            update public.jobs set status = 'done', phase = 'done', result = ${resultJson(result)}::jsonb
            where workspace_id = ${msg.workspaceId}::uuid and id = ${jobId}::uuid`.execute(tx);
        }
      });
    } catch (err) {
      failure = { err };
    }

    if (failure?.err instanceof ClaimLostError) {
      this.#logger.warn(`${requestId}: claim lost (re-claimed or finished elsewhere); this delivery rolled back`);
    } else if (failure) await this.#fail(queue, msg, at, failure.err, consumer);
    else {
      this.#countOutcome(queue, msg.kind, keptMessage ? 'retry' : 'done'); // a kept message is redelivered
      if (jobId) await this.#notify(msg.workspaceId, jobId);
    }
  }

  /**
   * One delivery of a three-phase handler (Rev 7 H1, Rev 7b F2/F8; 02 §3 Jobs; Task 13d):
   * 1. prepare — `withWorker` tx, fenced on the claim's `read_ct`: lock the `jobs` row; a `done` or `dead` job → a
   *    duplicate delivery, acked; `handler.prepare`; `null` → acked (job `done`, `result` untouched), else `decidePrepare`: perform (`in_flight`,
   *    `attempt + 1`, `request_hash`) or reconcile (`phase = 'reconcile'`, `attempt + 1`). A throw rolls back (phase
   *    unchanged) and takes the normal failure path.
   * 2. perform — NO transaction open; aborted at `visibilityTimeoutSeconds - 5`.
   *    A throw: the failure path with `phase = 'failed'` — except an abandoned (`perform_timeout`) non-idempotent
   *    perform, whose outcome is unknown: it stays `in_flight`, so its next delivery reconciles.
   * 3. finish — `withWorker` tx (message row locked, then the jobs row) fenced on `status` not `dead`/`done`, `phase` in (`in_flight`, `reconcile`) and `attempt` (a `jobs` row) or on
   *    `read_ct` (none); stale → discarded (`stale_finish`), nothing written. `handler.finish` → done (`phase = 'done'`,
   *    result, message deleted), or `FinishRetry` / `FinishDead`: finish's writes COMMIT with the recorded retry / death
   *    (`#recordFailure`; if another delivery re-claimed the message meanwhile, the retry goes on a fresh copy so its
   *    delay holds and the re-claimer loses its claim). Connection and serialization errors are retried in-process (`FINISH_RETRIES`, result kept);
   *    past that the message is redelivered after its vt and step 1 sees an `in_flight` job. Any other throw rolls back
   *    everything and takes the failure path (phase stays `in_flight`).
   * Messages without a `jobs` row skip every `jobs` write: prepare → perform → finish on each delivery.
   */
  async #processPhases(queue: QueueName, msg: QueueMessage, at: Delivery, consumer: RegisteredConsumer): Promise<void> {
    const handler = consumer.handler;
    let step: PrepareStep;
    try {
      step = await this.#worker(msg, at.requestId, (tx) => this.#preparePhase(tx, queue, msg, at, handler));
    } catch (err) {
      if (err instanceof ClaimLostError) this.#logger.warn(`${at.requestId}: claim lost before prepare; this delivery rolled back`);
      else await this.#fail(queue, msg, at, err, consumer);
      return;
    }
    if (step.kind === 'ack') {
      this.#countOutcome(queue, msg.kind, 'done');
      if (at.jobId) await this.#notify(msg.workspaceId, at.jobId);
      return;
    }

    let result: unknown;
    if (step.kind === 'perform') {
      const prepared = step.prepared;
      const deadlineMs = (consumer.performTimeoutSeconds ?? Math.max(1, this.config.visibilityTimeoutSeconds - PERFORM_DEADLINE_MARGIN_SECONDS)) * 1000;
      try {
        result = await performWithDeadline(
          (signal) =>
            handler.perform!(prepared, {
              msgId: at.msgId,
              attempt: at.deliveries,
              queue,
              requestId: at.requestId,
              idempotencyKey: msg.idempotencyKey,
              signal,
            }),
          deadlineMs,
          PERFORM_ABORT_GRACE_MS,
        );
      } catch (err) {
        // an abandoned perform's outcome is unknown (the request may be out): a non-idempotent job stays in_flight,
        // so its next delivery reconciles instead of re-sending blindly (H1); an idempotent one retries (same key).
        const unknown = err instanceof PerformTimeoutError && !prepared.idempotent;
        await this.#fail(queue, msg, at, err, consumer, unknown ? {} : { phase: 'failed' });
        return;
      }
    } else {
      result = { reconcile: true, reason: step.reason };
    }

    try {
      await this.testHooks.beforeFinish?.(msg);
    } catch (err) {
      this.#logger.warn(`${at.requestId}: delivery abandoned before finish (${errorText(err)})`);
      return;
    }
    await this.#finishWithRetries(queue, msg, at, consumer, result, step.ledgerAttempt);
  }

  async #preparePhase(tx: Transaction<DB>, queue: QueueName, msg: QueueMessage, at: Delivery, handler: QueueHandler): Promise<PrepareStep> {
    // the claim fence: another worker re-claimed the message (our vt ran out), or it is gone
    if (!(await this.transport.lockClaim(tx, this.#ref(queue, at, at.claim)))) throw new ClaimLostError();
    const job = at.jobId
      ? (
          await sql<{ status: string; phase: JobPhase; attempt: number; request_hash: string | null; max_attempts: number }>`
            select status, phase, attempt, request_hash, max_attempts from public.jobs
            where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid for update`.execute(tx)
        ).rows[0]
      : undefined;
    // a copy delivered more often than the max attempts (earlier deliveries never reported back)
    if (at.deliveries > 1 && at.deliveries > (job?.max_attempts ?? this.config.maxAttempts)) throw new RedeliveredPastMaxError();
    const ack = () => this.transport.ack(tx, this.#ref(queue, at, null));
    if (job && (job.phase === 'done' || job.status === 'done' || job.status === 'dead')) {
      await ack(); // a duplicate delivery of a finished (or dead-lettered) job
      return { kind: 'ack' };
    }

    const ctx = jobContext(tx, at, queue, keepUnsupported);
    const prepared = await handler.prepare!(tx, msg, ctx);
    if (prepared === null) {
      await ack();
      if (job) {
        // jobs.result is left as prepare's handler wrote it (D runs a single-phase kind's handle here)
        await sql`
          update public.jobs set status = 'done', phase = 'done'
          where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid`.execute(tx);
      }
      return { kind: 'ack' };
    }
    if (!job) return { kind: 'perform', prepared, ledgerAttempt: null };

    const decision = decidePrepare({ phase: job.phase, requestHash: job.request_hash }, prepared);
    const attempt = job.attempt + 1;
    const hash = decision.perform && decision.storeHash ? prepared.requestHash : job.request_hash;
    await sql`
      update public.jobs set attempt = ${attempt}::int, phase = ${decision.perform ? 'in_flight' : 'reconcile'},
        request_hash = ${hash}
      where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid`.execute(tx);
    return decision.perform
      ? { kind: 'perform', prepared, ledgerAttempt: attempt }
      : { kind: 'reconcile', reason: decision.reason, ledgerAttempt: attempt };
  }

  /** Step 3 with the in-process retries of transient (connection, serialization) failures. */
  async #finishWithRetries(
    queue: QueueName,
    msg: QueueMessage,
    at: Delivery,
    consumer: RegisteredConsumer,
    result: unknown,
    ledgerAttempt: number | null,
  ): Promise<void> {
    for (let retry = 0; ; retry++) {
      let outcome: 'done' | 'stale' | 'retry' | 'dead';
      const pending: { onDeadError: string | null } = { onDeadError: null };
      try {
        outcome = await this.#worker(msg, at.requestId, (tx) => {
          pending.onDeadError = null; // a fresh attempt at the transaction
          return this.#finishPhase(tx, queue, msg, at, consumer, result, ledgerAttempt, pending);
        });
      } catch (err) {
        if (err instanceof ClaimLostError) {
          this.#logger.warn(`${at.requestId}: stale_finish (claim lost: re-claimed or finished elsewhere); result discarded`);
          return;
        }
        if (isTransientDbError(err)) {
          if (retry < FINISH_RETRIES) {
            const waitMs = Math.max(50, Math.min(FINISH_RETRY_MAX_MS, backoffSeconds(retry + 1) * 1000));
            this.#logger.warn(`${at.requestId}: finish failed (${errorText(err)}); retry ${retry + 1}/${FINISH_RETRIES} in ${waitMs} ms`);
            await new Promise((res) => setTimeout(res, waitMs));
            continue;
          }
          // the message reappears after its vt and prepare sees an in_flight job (idempotent re-send or reconcile)
          this.#logger.error(`${at.requestId}: finish failed ${FINISH_RETRIES + 1} times (${errorText(err)}); left for redelivery`);
          return;
        }
        await this.#fail(queue, msg, at, err, consumer);
        return;
      }
      if (outcome === 'stale') {
        this.#logger.warn(`${at.requestId}: stale_finish (the job's attempt moved on or it finished elsewhere); result discarded`);
        return;
      }
      if (outcome === 'dead') this.#logger.warn(`${at.requestId} ${msg.kind} dead-lettered by finish`);
      // onDead already ran inside the finish transaction (atomic with the dead-lettering). Only when it threw there (its
      // writes rolled back to the savepoint, finish's integration_calls and breaker rows kept) is it retried here
      if (pending.onDeadError !== null) await this.#onDeadAfterCommit(msg, at, consumer, queue, pending.onDeadError);
      this.#countOutcome(queue, msg.kind, outcome);
      if (at.jobId) await this.#notify(msg.workspaceId, at.jobId);
      return;
    }
  }

  async #finishPhase(
    tx: Transaction<DB>,
    queue: QueueName,
    msg: QueueMessage,
    at: Delivery,
    consumer: RegisteredConsumer,
    result: unknown,
    ledgerAttempt: number | null,
    pending: { onDeadError: string | null },
  ): Promise<'done' | 'stale' | 'retry' | 'dead'> {
    let claimMoved = false;
    if (ledgerAttempt !== null) {
      // the message row first, then the jobs row: the order prepare and the failure path lock them in (no deadlock
      // with a delivery that re-claimed the message). Fenced on the job, not the claim: a result whose claim ran out
      // but whose attempt is still current is applied, and the re-claiming delivery then loses its claim.
      claimMoved = (await this.transport.lockMessage(tx, this.#ref(queue, at, null))) !== at.claim;
      const job = (
        await sql<{ phase: JobPhase; attempt: number; status: string }>`
          select phase, attempt, status from public.jobs
          where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid for update`.execute(tx)
      ).rows[0];
      // a job dead-lettered meanwhile (a poisoned redelivery keeps its phase) or already done must not be finished again
      if (!job || job.status === 'dead' || job.status === 'done') return 'stale';
      if ((job.phase !== 'in_flight' && job.phase !== 'reconcile') || job.attempt !== ledgerAttempt) return 'stale';
    } else {
      if (!(await this.transport.lockClaim(tx, this.#ref(queue, at, at.claim)))) throw new ClaimLostError();
    }

    const ctx = jobContext(tx, at, queue, keepUnsupported);
    const out = await consumer.handler.finish!(tx, result, msg, ctx);
    // without a ledger row (prepare found none) the failure is counted by read_ct
    const counted: Delivery = ledgerAttempt === null ? { ...at, jobId: null } : at;
    if (isFinishRetry(out)) {
      const { reason, onDeadPending } = await this.#recordFailure(
        tx,
        queue,
        msg,
        counted,
        new RetryLaterError(out.retryInSeconds, 'finish_retry'),
        consumer,
        { phase: 'failed', resendCopy: claimMoved, onDeadInFinish: true },
      );
      if (onDeadPending) pending.onDeadError = onDeadPending;
      return reason ? 'dead' : 'retry';
    }
    if (isFinishDead(out)) {
      const { onDeadPending } = await this.#recordFailure(tx, queue, msg, counted, new Error(out.reason), consumer, {
        // a reconciled job keeps phase 'reconcile' (D: `reconcile` → dead); an attempt that ran is 'failed'
        phase: isReconcile(result) ? undefined : 'failed',
        deadReason: out.reason,
        runOnDead: out.runOnFailure !== false,
        onDeadInFinish: true,
      });
      if (onDeadPending) pending.onDeadError = onDeadPending;
      return 'dead';
    }
    await this.transport.ack(tx, this.#ref(queue, at, null));
    if (ledgerAttempt !== null) {
      await sql`
        update public.jobs set status = 'done', phase = 'done', result = ${resultJson(out)}::jsonb
        where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid`.execute(tx);
    }
    return 'done';
  }

  /**
   * The ledger's failure count, max attempts and age of a job (`jobs.attempts`, `jobs.max_attempts`, `now() -
   * created_at`); `JOBS_CONFIG`'s default when the row is missing. `lock` takes the row lock the failure transaction's
   * update needs anyway.
   */
  async #ledgerLimits(
    tx: Transaction<DB>,
    ws: string,
    jobId: string,
    lock: boolean,
  ): Promise<{ attempts: number; maxAttempts: number; exists: boolean; ageSeconds: number }> {
    const r = await sql<{ attempts: number; max_attempts: number; age: number }>`
      select attempts, max_attempts, extract(epoch from now() - created_at)::float8 age
      from public.jobs where workspace_id = ${ws}::uuid and id = ${jobId}::uuid
      ${lock ? sql`for update` : sql``}`.execute(tx);
    const row = r.rows[0];
    return row
      ? { attempts: row.attempts, maxAttempts: row.max_attempts, exists: true, ageSeconds: row.age }
      : { attempts: 0, maxAttempts: this.config.maxAttempts, exists: false, ageSeconds: 0 };
  }

  /**
   * The failure transaction (after the handler's rollback), fenced on the delivery's `read_ct`: `#recordFailure`.
   * `opts.phase` (three-phase deliveries whose perform failed) also sets `jobs.phase`.
   */
  async #fail(
    queue: QueueName,
    msg: QueueMessage,
    at: Delivery,
    err: unknown,
    consumer: RegisteredConsumer | null,
    opts: FailureOptions = {},
  ): Promise<void> {
    let lost = false;
    let recorded: { reason: string | null; error: string } = { reason: null, error: errorText(err) };
    // A DeadJobError is final: a redelivery would run the handler again just to die again, so a throwing onDead is
    // retried here, in the dead-letter transaction only (the last round dead-letters without it).
    const inProcess = err instanceof DeadJobError;
    for (let round = 0; ; round++) {
      try {
        await this.#worker(msg, at.requestId, async (tx) => {
          // fence: record nothing if the message is gone or was re-claimed since this delivery (another worker owns
          // it now, or an earlier commit whose outcome we did not see already finished it)
          if (!(await this.transport.lockClaim(tx, this.#ref(queue, at, at.claim)))) {
            lost = true;
            return;
          }
          recorded = await this.#recordFailure(tx, queue, msg, at, err, consumer, inProcess ? { ...opts, onDeadFinal: round >= ON_DEAD_EXTRA_DELIVERIES } : opts);
        });
        break;
      } catch (e) {
        if (inProcess && e instanceof OnDeadError && round < ON_DEAD_EXTRA_DELIVERIES) {
          this.#logger.warn(`${at.requestId}: onDead failed (${errorText(e)}); dead-letter retry ${round + 1}/${ON_DEAD_EXTRA_DELIVERIES}`);
          await new Promise((res) => setTimeout(res, ON_DEAD_RETRY_BASE_MS * 2 ** round));
          continue;
        }
        // nothing recorded: the message reappears when its claim's visibility timeout ends, and is retried
        this.#logger.error(`${at.requestId}: failure handling failed (${errorText(e)}); original error: ${recorded.error}`);
        return;
      }
    }
    if (lost) {
      this.#logger.warn(`${at.requestId}: claim lost before the failure was recorded (${recorded.error}); nothing recorded`);
      return;
    }
    this.#countOutcome(queue, msg.kind, recorded.reason ? 'dead' : 'retry');
    if (recorded.reason) this.#logger.warn(`${at.requestId} ${msg.kind} dead-lettered (${recorded.reason}): ${recorded.error}`);
    if (at.jobId) await this.#notify(msg.workspaceId, at.jobId);
  }

  /**
   * Records a failed attempt in `tx` (the caller holds the claim or the job's fence): dead-letter, schedule the retry,
   * or — for a pause (`RetryLaterError` with `countsAsAttempt: false`) — re-send the message as a fresh copy. Used by
   * the failure transaction and, for `FinishRetry` / `FinishDead`, inside the finish transaction (whose writes commit).
   *
   * Failures are counted by the ledger (`jobs.attempts`, compared with `jobs.max_attempts`) when the message has a
   * `jobs` row, else by the deliveries of this message copy (the delivery count, with `JOBS_CONFIG.maxAttempts`), where a
   * delivery that never reported back counts as a failure. A pause consumes neither: the ledger is left alone and the
   * fresh copy's `read_ct` starts over. (Rev 7b F8) A ledger job older than `maxJobAgeSeconds` that would be retried
   * or paused goes dead instead (`max_age`, `last_error = 'max_age: <error>'`).
   */
  async #recordFailure(
    tx: Transaction<DB>,
    queue: QueueName,
    msg: QueueMessage,
    at: Delivery,
    err: unknown,
    consumer: RegisteredConsumer | null,
    opts: FailureOptions = {},
  ): Promise<{ reason: string | null; error: string; onDeadPending: string | null }> {
    let error = errorText(err);
    const dlq = this.config.dlqOf[queue];
    const phase = opts.phase ?? null;
    const ledger = at.jobId ? await this.#ledgerLimits(tx, msg.workspaceId, at.jobId, true) : null;
    const limit = ledger?.maxAttempts ?? this.config.maxAttempts;
    const prior = ledger?.exists ? ledger.attempts : at.deliveries - 1;
    const poisoned = err instanceof RedeliveredPastMaxError;
    const paused = consumer !== null && !poisoned && opts.deadReason === undefined && isPause(err);
    // a poisoned copy: the deliveries that never reported back count as failures (at least the limit)
    const failures = paused ? prior : poisoned ? Math.max(prior, at.deliveries - 1) : prior + 1;
    let reason: string | null = !consumer
      ? 'no_consumer'
      : opts.deadReason !== undefined
        ? opts.deadReason
        : err instanceof DeadJobError
          ? 'dead_job'
          : poisoned || (!paused && failures >= limit)
            ? 'max_attempts'
            : null;
    if (reason === null && ledger?.exists && ledger.ageSeconds > this.config.maxJobAgeSeconds) {
      // (Rev 7b F8) a pause, retry or breaker block cannot keep an old job alive forever
      reason = 'max_age';
      error = `max_age: ${error}`.slice(0, MAX_ERROR_CHARS);
    }
    const ctx = jobContext(tx, at, queue, keepUnsupported);
    let onDeadPending: string | null = null;

    if (reason) {
      const dead: DeadLetter = { queue, message: msg, error, attempts: failures, deadAt: new Date().toISOString() };
      if (reason !== 'no_consumer') dead.reason = reason;
      await this.#moveToDlq(tx, queue, dlq, at, dead);
      if (at.jobId) {
        await sql`
          update public.jobs set status = 'dead', attempts = ${failures}::int, last_error = ${error}, dead_reason = ${reason},
            phase = coalesce(${phase}::text, phase)
          where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid`.execute(tx);
      }
      if (consumer?.handler.onDead && opts.runOnDead !== false) {
        if (opts.onDeadInFinish) {
          if (!(await this.#onDead(tx, consumer.handler, msg, error, ctx, true, true))) onDeadPending = error;
        } else await this.#onDead(tx, consumer.handler, msg, error, ctx, opts.onDeadFinal ?? ctx.attempt >= limit + ON_DEAD_EXTRA_DELIVERIES);
      }
    } else if (paused) {
      // no attempt consumed: a fresh copy (read_ct 0) replaces the claimed one in this transaction. The queue
      // never looks empty to another transaction (clearIfEmpty's `not exists` sees the claimed copy until this
      // commits, the fresh one after), so its queue_ready flag stays as it is (Task 13e re-checked).
      const delay = retryDelaySeconds(err, failures);
      await this.transport.resend(tx, this.#ref(queue, at, at.claim), msg, delay);
      if (at.jobId) {
        await sql`
          update public.jobs set last_error = ${error},
            run_after = now() + make_interval(secs => ${delay}::double precision), phase = coalesce(${phase}::text, phase)
          where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid`.execute(tx);
      }
    } else {
      const delay = retryDelaySeconds(err, failures);
      if (opts.resendCopy) {
        await this.transport.resend(tx, this.#ref(queue, at, null), msg, delay, { countAttempt: true }); // a real failure after the claim moved: counts
      } else {
        await this.transport.retryIn(tx, this.#ref(queue, at, at.claim), delay);
      }
      if (at.jobId) {
        await sql`
          update public.jobs set status = 'failed', attempts = ${failures}::int, last_error = ${error},
            run_after = now() + make_interval(secs => ${delay}::double precision), phase = coalesce(${phase}::text, phase)
          where workspace_id = ${msg.workspaceId}::uuid and id = ${at.jobId}::uuid`.execute(tx);
      }
    }
    return { reason, error, onDeadPending };
  }

  /**
   * Runs `onDead` under a savepoint. A throw rolls the whole dead-letter transaction back (`OnDeadError`: the message
   * is retried after its visibility timeout) for `ON_DEAD_EXTRA_DELIVERIES` deliveries of the message copy past
   * `maxAttempts` (the job's max attempts); once `final` (from that delivery count, or the caller's own bound) only
   * `onDead`'s own writes are rolled back and the message is dead-lettered regardless.
   */
  async #onDead(
    tx: Transaction<DB>,
    handler: QueueHandler,
    msg: QueueMessage,
    error: string,
    ctx: JobContext,
    final: boolean,
    quiet = false,
  ): Promise<boolean> {
    await sql`savepoint wb_on_dead`.execute(tx);
    const mark = afterCommitMark(tx);
    try {
      await handler.onDead?.(msg, error, ctx);
      await sql`release savepoint wb_on_dead`.execute(tx);
      return true;
    } catch (err) {
      if (!final) throw new OnDeadError(err);
      await sql`rollback to savepoint wb_on_dead`.execute(tx);
      afterCommitRollbackTo(tx, mark); // onDead's afterCommit callbacks die with its writes
      // `quiet`: the finish transaction, whose caller retries onDead after the commit and logs there
      if (quiet) this.#logger.warn(`${ctx.requestId}: onDead failed in the finish transaction (${errorText(err)}); retrying after commit`);
      else this.#logger.error(`${ctx.requestId}: onDead failed on delivery ${ctx.attempt}; dead-lettered without it: ${errorText(err)}`);
      return false;
    }
  }

  /**
   * Fallback for an `onDead` that threw inside the finish transaction (`onDeadInFinish`; rolled back to its savepoint
   * there), run after that transaction committed: each try is its own transaction (a throw rolls back only `onDead`'s
   * writes), `ON_DEAD_EXTRA_DELIVERIES` retries; after that the job stays dead-lettered without it (logged, and counted
   * in `wb_job_on_dead_failed_total{queue}`).
   */
  async #onDeadAfterCommit(msg: QueueMessage, at: Delivery, consumer: RegisteredConsumer, queue: QueueName, error: string): Promise<void> {
    for (let round = 0; ; round++) {
      try {
        await this.#worker(msg, at.requestId, async (tx) => {
          const ctx = jobContext(tx, at, queue, keepUnsupported);
          await consumer.handler.onDead?.(msg, error, ctx);
        });
        return;
      } catch (err) {
        if (round >= ON_DEAD_EXTRA_DELIVERIES) {
          this.#logger.error(`${at.requestId}: onDead failed ${round + 2} times; the job stays dead-lettered without it: ${errorText(err)}`);
          this.metrics?.onDeadFailed(queue);
          return;
        }
        this.#logger.warn(`${at.requestId}: onDead failed (${errorText(err)}); retry ${round + 1}/${ON_DEAD_EXTRA_DELIVERIES}`);
        await new Promise((res) => setTimeout(res, ON_DEAD_RETRY_BASE_MS * 2 ** round));
      }
    }
  }

  /** A claimed body that is not a `QueueMessage` (or has a non-uuid workspace): straight to the DLQ, no handler. */
  async #deadLetterInvalid(queue: QueueName, row: ClaimedRow, requestId: string): Promise<void> {
    const dead = { queue, message: row.message, error: 'invalid_message', attempts: row.deliveries, deadAt: new Date().toISOString() };
    try {
      // `dead_letters` and `queue_outbox` are tenant tables: the insert needs the outbox row's workspace in the claims (withQueue's `{}` is rejected by RLS)
      const workspaceId = row.workspaceId ?? invalidWorkspace(row.message);
      await this.db.withWorker(workspaceId, requestId, (tx) => this.#moveToDlq(tx, queue, this.config.dlqOf[queue], { msgId: row.msgId, workspaceId }, dead));
      this.#countOutcome(queue, 'invalid', 'dead');
      this.#logger.warn(`${requestId}: invalid message dead-lettered`);
    } catch (e) {
      this.#logger.error(`${requestId}: dead-lettering an invalid message failed: ${errorText(e)}`);
    }
  }

  async #moveToDlq(tx: Transaction<DB>, queue: string, dlq: string, at: { msgId: string; workspaceId: string }, dead: unknown): Promise<void> {
    await this.transport.deadLetter(tx, dlq, dead, { queue, msgId: at.msgId, workspaceId: at.workspaceId });
  }

  /** The message reference of a delivery, fenced on `claim` (null = not fenced). */
  #ref(queue: string, at: Delivery, claim: number | null): MessageRef {
    return { queue, msgId: at.msgId, workspaceId: at.workspaceId, claim };
  }

  /** `wb_jobs_total`: a kind the config does not route is labelled `unknown` (no unbounded label values). */
  #countOutcome(queue: QueueName, kind: string, outcome: JobOutcome): void {
    this.metrics?.jobOutcome(queue, Object.hasOwn(this.config.routes, kind) ? kind : 'unknown', outcome);
  }

  async #notify(workspaceId: string, jobId: string): Promise<void> {
    if (!this.notifier) return;
    try {
      // (Rev 7 H3, Task 13h) withWorker never tracks an LSN (only withTenant/withDdl do), so this is null outside a
      // request context; a future request/job-scoped caller of RealtimeService with a real commit sends the LSN.
      await this.notifier.notifyJob(workspaceId, jobId, this.db.lastCommitLsn());
    } catch (err) {
      this.#logger.warn(`notifyJob ${jobId} failed: ${errorText(err)}`);
    }
  }
}
