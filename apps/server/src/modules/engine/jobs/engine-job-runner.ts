import { Inject, Injectable } from '@nestjs/common';
import type { PostAction, QueueMessage } from '@wb/types';
import type { Transaction } from 'kysely';
import { sql } from 'kysely';
import { inTransaction } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { type JobContext, QueueConsumer, type QueueHandler } from '../../jobs/consumer.decorator';
import { DeadJobError } from '../../jobs/dead-job.error';
import { JOBS_CONFIG, type JobsConfig } from '../../jobs/jobs.config';
import { resultJson } from '../../jobs/jobs.runner';
import { QUEUE_OF_KIND } from '../../jobs/queues';
import type { FinishDead, FinishRetry } from '../../jobs/finish-retry';
import { isReconcile, PerformTimeoutError, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import { EngineJobsService, type EngineJobKind, type JobRow } from './engine-jobs.service';
import { policyRetry } from './retry-policy';

/** The kinds routed to `wb_jobs` (02 §7). */
export const ENGINE_JOB_KINDS = Object.keys(QUEUE_OF_KIND).filter((k) => QUEUE_OF_KIND[k] === 'wb_jobs') as EngineJobKind[];

/**
 * A handler fails with this to choose how its job is retried (Task 6). `permanent` → dead at once; otherwise
 * retried per the retry policy (`policyRetry`), never sooner than `retryAfterSeconds` (an upstream Retry-After).
 */
export class JobFailure extends Error {
  readonly permanent: boolean;
  readonly retryAfterSeconds: number | undefined;
  constructor(message: string, opts: { permanent?: boolean; retryAfterSeconds?: number } = {}) {
    super(message);
    this.name = 'JobFailure';
    this.permanent = opts.permanent ?? false;
    this.retryAfterSeconds = opts.retryAfterSeconds;
  }
}

export interface EngineJobContext {
  workspaceId: string;
  requestId: string;
  /**
   * Aborted `visibilityTimeoutSeconds - 5` s (55 s) after the delivery started: the same deadline N gives a `perform`
   * (PERFORM_DEADLINE_MARGIN_SECONDS). A single-phase `handle` runs inside the job transaction, so this is
   * cooperative: a handler that runs long must check it and throw; long or external work belongs in `perform` (6b).
   * A single-phase handler must not await external I/O (HTTP, SMTP, ...): the job transaction is open meanwhile and
   * `idle_in_transaction_session_timeout` (10 s) would kill it.
   */
  signal: AbortSignal;
}

/** What a three-phase kind's `prepare` returns (Task 6b; `PreparedBase` is N's). */
export interface EnginePrepared extends PreparedBase {
  /** = `job.idempotency_key`: sent upstream as `Idempotency-Key` on every attempt. */
  idempotencyKey: string;
  request: unknown;
  /**
   * The post-action's retry policy (null/absent: default). Additive to the plan's `EnginePrepared`: `perform` has no
   * `job`, so this is how a retryable failure of `perform` gets `policyRetry`'s delay.
   */
  retry?: PostAction['retry'];
}

type SinglePhaseFn = (job: JobRow, ctx: EngineJobContext & { tx: Transaction<DB> }) => Promise<Record<string, unknown> | null | void>;
export interface SinglePhaseHandler {
  handle(tx: Transaction<DB>, job: JobRow, ctx: EngineJobContext): Promise<Record<string, unknown> | null | void>;
}
export interface ThreePhaseHandler {
  /** Must return a FRESH object on every delivery: the runner keys per-delivery facts on object identity (a WeakMap). */
  prepare(tx: Transaction<DB>, job: JobRow, ctx: EngineJobContext): Promise<EnginePrepared | null>;
  perform(prepared: EnginePrepared, ctx: PerformContext): Promise<unknown>;
  /**
   * `performed` is `Reconcile` when perform was skipped: run the action's `onFailure` writes; the runner then forces the
   * job dead (`reconcile_failed`, `runOnFailure: false`) whatever this returns, so `on_failure` runs here, once, and not
   * again through N's dead hook. Otherwise may return `FinishRetry`/`FinishDead`.
   *
   * A `JobFailure({permanent})` thrown from `finish` becomes `DeadJobError` and ROLLS BACK the finish writes. A kind
   * that must keep them for a permanent outcome returns `FinishDead{reason: 'permanent'}` instead.
   */
  finish(
    tx: Transaction<DB>,
    job: JobRow,
    performed: unknown | Reconcile,
    ctx: EngineJobContext,
  ): Promise<Record<string, unknown> | FinishRetry | FinishDead | null | void>;
  /**
   * (Task 13) The job was dead-lettered (attempts used up, a permanent failure, a `FinishDead` without `runOnFailure: false`):
   * runs in the dead-letter transaction, where the action's `on_failure` policy writes its notifications and fallback job. NOT
   * called for a reconcile (its `finish` already ran `on_failure`). `error` is the ledger's `last_error`.
   */
  onDead?(tx: Transaction<DB>, job: JobRow, error: string, ctx: EngineJobContext): Promise<void>;
}

/**
 * A single-phase handler (Task 6: a function `(job, ctx)` with the job transaction as `ctx.tx`, or `{handle}`) or a
 * three-phase one (Task 6b `{prepare, perform, finish}`; only these call out).
 */
export type EngineJobHandler = SinglePhaseFn | SinglePhaseHandler | ThreePhaseHandler;

const isThreePhase = (h: EngineJobHandler): h is ThreePhaseHandler =>
  typeof h === 'object' && 'prepare' in h && 'perform' in h && 'finish' in h;
const hasAnyPhase = (h: object): boolean => 'prepare' in h || 'perform' in h || 'finish' in h;

const HANDLERS = new Map<EngineJobKind, EngineJobHandler>();

/** Registers the handler of `kind` (tracks do it in `onModuleInit`); a later registration replaces the earlier one. */
export function registerEngineHandler(kind: EngineJobKind, handler: EngineJobHandler): void {
  if (typeof handler === 'object' && !isThreePhase(handler) && !('handle' in handler) && hasAnyPhase(handler)) {
    throw new Error(`registerEngineHandler(${kind}): a three-phase handler needs all of prepare, perform and finish (or a single-phase handle)`);
  }
  HANDLERS.set(kind, handler);
}

/**
 * The track-facing registration (exported by the engine façade instead of `registerEngineHandler`): a track registers the kind it
 * OWNS, and may not replace a handler that is already there (a core engine kind, or another track's). The same class registering
 * again is allowed: a second application context of one process (tests) builds a new instance of the same handler.
 */
export function registerTrackEngineHandler(kind: EngineJobKind, handler: EngineJobHandler): void {
  const existing = HANDLERS.get(kind);
  if (existing !== undefined && !(typeof existing === 'object' && typeof handler === 'object' && existing.constructor === handler.constructor && existing.constructor !== Object)) {
    throw new Error(`registerTrackEngineHandler(${kind}): a handler is already registered for this kind and a track may not replace it`);
  }
  registerEngineHandler(kind, handler);
}

export const handlerFor = (kind: string): EngineJobHandler | undefined => HANDLERS.get(kind as EngineJobKind);

/**
 * How a handler's error reaches N's runner, which owns the ledger bookkeeping (attempts, status, `run_after`, DLQ):
 * `permanent` → `DeadJobError`; a retryable `JobFailure` (or an aborted handler) → `RetryLaterError` via `policyRetry`
 * (default policy: N applies its full-jitter backoff, `max(backoff, Retry-After)`); anything else is a bug and goes to
 * N unchanged (its backoff, dead after `max_attempts`).
 */
export function failureToQueueError(err: unknown, priorFailures: number, policy: PostAction['retry'] = null): unknown {
  if (err instanceof JobFailure) {
    if (err.permanent) return new DeadJobError(err.message);
    return policyRetry(priorFailures + 1, err.retryAfterSeconds ?? null, policy, err.message);
  }
  if (err instanceof Error && err.name === 'AbortError') return policyRetry(priorFailures + 1, null, policy, 'job_aborted');
  return err;
}

/** An `AbortSignal` that aborts after `ms`; `clear()` cancels the timer. */
export function deadlineSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(Object.assign(new Error('job_deadline'), { name: 'AbortError' })), ms);
  timer.unref?.();
  return { signal: abort.signal, clear: () => clearTimeout(timer) };
}

const PERFORM_DEADLINE_MARGIN_SECONDS = 5;

/** Per delivery facts `perform` needs but does not receive (it has no `job`): keyed on the prepared object N hands back. */
const PREPARED_META = new WeakMap<object, { kind: string; failures: number }>();

/**
 * The `wb_jobs` consumer (Track D Task 6/6b; the sole one). N's `JobsRunner` owns the ledger bookkeeping: it locks the
 * `jobs` row, acks a stray delivery of a `done`/`dead` job without running it, decides in-flight redelivery
 * (`decidePrepare`), counts failures (`attempts`), backs off, dead-letters at `max_attempts` and notifies; this class
 * only runs the kind's handler.
 *
 * It always implements N's three phases. A single-phase kind runs `handle` in `prepare`'s transaction, writes
 * `jobs.result` and returns `null` (N acks; perform/finish skipped). A three-phase kind delegates each phase;
 * `perform` runs with no transaction open, `finish` may return `FinishRetry`/`FinishDead` (passed through) or
 * receive a `Reconcile` (the job then always ends dead, `reconcile_failed`).
 */
@Injectable()
@QueueConsumer('wb_jobs', { kinds: [...ENGINE_JOB_KINDS] })
export class EngineJobRunner implements QueueHandler<EnginePrepared, unknown> {
  constructor(
    private readonly ledger: EngineJobsService,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
  ) {}

  #deadline(): { signal: AbortSignal; clear: () => void } {
    return deadlineSignal(Math.max(1, this.config.visibilityTimeoutSeconds - PERFORM_DEADLINE_MARGIN_SECONDS) * 1000);
  }

  async prepare(tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext): Promise<EnginePrepared | null> {
    const job = await this.ledger.load(tx, msg.workspaceId, msg.jobId);
    if (!job) throw new DeadJobError('job_not_found');
    const handler = HANDLERS.get(msg.kind as EngineJobKind);
    if (!handler) throw new DeadJobError(`no_handler: ${msg.kind}`);

    const deadline = this.#deadline();
    const jobCtx: EngineJobContext = { workspaceId: msg.workspaceId, requestId: ctx.requestId, signal: deadline.signal };
    let policy: PostAction['retry'] = null;
    try {
      if (isThreePhase(handler)) {
        const prepared = await handler.prepare(tx, job, jobCtx);
        if (prepared === null) return null;
        policy = prepared.retry ?? null;
        PREPARED_META.set(prepared, { kind: msg.kind, failures: job.attempts });
        return prepared;
      }
      const result = typeof handler === 'function' ? await handler(job, { ...jobCtx, tx }) : await handler.handle(tx, job, jobCtx);
      await sql`
        update public.jobs set result = ${resultJson(result ?? null)}::jsonb
        where workspace_id = ${msg.workspaceId}::uuid and id = ${msg.jobId}::uuid`.execute(tx);
      return null;
    } catch (err) {
      throw failureToQueueError(err, job.attempts, policy);
    } finally {
      deadline.clear();
    }
  }

  /** NO transaction open (asserted outside production). `ctx.signal` is N's 55 s abort; it goes to the handler as is. */
  async perform(prepared: EnginePrepared, ctx: PerformContext): Promise<unknown> {
    if (process.env.NODE_ENV !== 'production' && inTransaction()) throw new Error('perform_in_transaction: perform must run with no transaction open');
    const meta = PREPARED_META.get(prepared);
    const handler = meta && HANDLERS.get(meta.kind as EngineJobKind);
    if (!meta || !handler || !isThreePhase(handler)) throw new DeadJobError(`no_three_phase_handler: ${meta?.kind ?? 'unknown'}`);
    try {
      return await handler.perform(prepared, ctx);
    } catch (err) {
      // an aborted non-idempotent perform may have been sent: leave the job in_flight so it reconciles, never re-sends
      if (!prepared.idempotent && ctx.signal.aborted) throw new PerformTimeoutError();
      throw failureToQueueError(err, meta.failures, prepared.retry ?? null);
    }
  }

  /** The kind's `onDead` (Task 13: `on_failure`), in N's dead-letter transaction; a kind without one has nothing to do. */
  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    const handler = HANDLERS.get(msg.kind as EngineJobKind);
    if (!handler || typeof handler !== 'object' || !('onDead' in handler) || typeof handler.onDead !== 'function') return;
    const job = await this.ledger.load(ctx.tx, msg.workspaceId, msg.jobId);
    if (!job) return;
    const deadline = this.#deadline();
    try {
      await handler.onDead(ctx.tx, job, error, { workspaceId: msg.workspaceId, requestId: ctx.requestId, signal: deadline.signal });
    } finally {
      deadline.clear();
    }
  }

  async finish(tx: Transaction<DB>, performed: unknown, msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    const job = await this.ledger.load(tx, msg.workspaceId, msg.jobId);
    if (!job) throw new DeadJobError('job_not_found');
    const handler = HANDLERS.get(msg.kind as EngineJobKind);
    if (!handler || !isThreePhase(handler)) throw new DeadJobError(`no_three_phase_handler: ${msg.kind}`);
    const deadline = this.#deadline();
    try {
      const out = (await handler.finish(tx, job, performed, { workspaceId: msg.workspaceId, requestId: ctx.requestId, signal: deadline.signal })) ?? null;
      // a reconciled attempt always ends dead: the kind's finish has run its on_failure writes (they commit), so N's
      // dead hook must not run it again
      if (isReconcile(performed)) return { reason: 'reconcile_failed', runOnFailure: false } satisfies FinishDead;
      return out;
    } catch (err) {
      throw failureToQueueError(err, job.attempts);
    } finally {
      deadline.clear();
    }
  }
}
