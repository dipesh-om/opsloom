import type { QueueName } from './queues';

// Three-phase queue handlers (02 §3 Jobs, Rev 7 H1 — no external call inside a database transaction; Rev 7b F2;
// Track N Task 13d). The names below are frozen in 02 (Rev 7 reconcile). The phase driver itself runs inside
// `JobsRunner` (it shares the runner's claim fence and failure path); this file holds its contract and its
// pure decisions.
//
//   prepare(tx)  — a `withWorker` transaction: lock the `jobs` row, decide (decidePrepare), set `phase = 'in_flight'`,
//                  `attempt += 1`, `request_hash`, commit.
//   perform()    — NO transaction open; aborted through `PerformContext.signal` before the visibility timeout.
//   finish(tx)   — a `withWorker` transaction fenced on `phase` and `attempt`; `phase = 'done'`, delete the message,
//                  commit. May return `FinishRetry` / `FinishDead` (finish-retry.ts) to commit its writes and retry / die.

/** What the runner stores and decides on; the handler adds its own request fields. */
export interface PreparedBase {
  /** Stored in `jobs.request_hash`; a redelivered in-flight attempt whose request changed is reconciled. */
  requestHash: string;
  /** May the request be re-sent (with the same `Idempotency-Key`) when an in-flight attempt's outcome is unknown? */
  idempotent: boolean;
}

export type ReconcileReason = 'in_flight_not_idempotent' | 'request_changed' | 'stale_in_flight';

/** What `finish` receives instead of perform's result when perform was skipped: the action's `on_failure` path. */
export interface Reconcile {
  reconcile: true;
  reason: ReconcileReason;
}

const RECONCILE_REASONS: ReadonlySet<string> = new Set<ReconcileReason>(['in_flight_not_idempotent', 'request_changed', 'stale_in_flight']);

export const isReconcile = (r: unknown): r is Reconcile =>
  typeof r === 'object' &&
  r !== null &&
  (r as { reconcile?: unknown }).reconcile === true &&
  RECONCILE_REASONS.has((r as { reason?: unknown }).reason as string);

export interface PerformContext {
  msgId: string;
  /** Delivery number. */
  attempt: number;
  queue: QueueName;
  requestId: string;
  /** = `jobs.idempotency_key` (the message's `idempotencyKey`), identical on every attempt: send it as `Idempotency-Key`. */
  idempotencyKey: string;
  /**
   * Aborted when perform runs past `visibilityTimeoutSeconds - 5`. Settle promptly on abort (return the outcome, e.g.
   * "unknown" for a request already sent); after a short grace perform is abandoned as `perform_timeout` and, the
   * outcome being unknown, the job stays `in_flight` (the next delivery re-sends only an idempotent request).
   */
  signal: AbortSignal;
}

export type JobPhase = 'pending' | 'in_flight' | 'done' | 'failed' | 'reconcile';

export type PrepareDecision = { perform: true; storeHash: boolean } | { perform: false; reason: ReconcileReason };

/**
 * What a (non-`done`) job does after `prepare` (02 §3 Jobs, Task 13d step 1):
 * - `pending` / `failed` → perform; the new request hash is stored;
 * - `in_flight` (a redelivery after a crash or a partition): a changed request hash → reconcile `request_changed`;
 *   an idempotent operation → perform again (same `Idempotency-Key`); otherwise reconcile `in_flight_not_idempotent`;
 * - `reconcile` (set by `private.reconcile_jobs()` for an attempt stuck in flight): an idempotent operation (same request hash)
 *   → perform again, like `in_flight`; a changed hash gives `request_changed`; a non-idempotent operation reconciles `stale_in_flight`.
 */
export function decidePrepare(job: { phase: JobPhase; requestHash: string | null }, prepared: PreparedBase): PrepareDecision {
  switch (job.phase) {
    case 'pending':
    case 'failed':
      return { perform: true, storeHash: true };
    case 'in_flight':
      if (job.requestHash !== null && job.requestHash !== prepared.requestHash) return { perform: false, reason: 'request_changed' };
      return prepared.idempotent ? { perform: true, storeHash: false } : { perform: false, reason: 'in_flight_not_idempotent' };
    case 'reconcile':
      // the reaper found the attempt idle in flight: the same situation as an `in_flight` redelivery, so an idempotent
      // operation is performed again (same key) instead of being dead-lettered; a changed request stays a reconcile
      if (prepared.idempotent) return job.requestHash !== null && job.requestHash !== prepared.requestHash ? { perform: false, reason: 'request_changed' } : { perform: true, storeHash: false };
      return { perform: false, reason: 'stale_in_flight' };
    case 'done':
      throw new Error('decidePrepare: a done job is acknowledged, not prepared');
  }
}

/** SQLSTATE classes/codes after which the same transaction can simply be tried again. */
const TRANSIENT_SQLSTATE = /^(08|57P0[1-3]|40001|40P01)/;
const TRANSIENT_NODE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT']);
const TRANSIENT_MESSAGE = /Connection terminated|connection error and is not queryable|Connection ended|timeout exceeded when trying to connect/i;

/**
 * A lost connection (killed backend, pooler restart, network) or a serialization/deadlock failure: `finish` is retried
 * in-process with its result kept in memory (Task 13d step 3). Anything else is a handler bug and takes the normal
 * failure path.
 */
export function isTransientDbError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && (TRANSIENT_SQLSTATE.test(code) || TRANSIENT_NODE_CODES.has(code))) return true;
  return TRANSIENT_MESSAGE.test(err.message);
}

/** perform ran past its deadline and did not settle after the abort: its outcome is unknown (it may have been sent). */
export class PerformTimeoutError extends Error {
  constructor() {
    super('perform_timeout');
    this.name = 'PerformTimeoutError';
  }
}

/**
 * Runs `perform(signal)` with a deadline: at `ms` the signal is aborted; a perform that honours the signal and settles
 * within `graceMs` (e.g. returns an "unknown outcome" for its aborted request) is used as is. Otherwise the returned
 * promise rejects with `PerformTimeoutError` — even when perform ignores the signal (its eventual result is dropped),
 * so a hanging upstream call cannot hold the delivery (and its lease) forever.
 */
export function performWithDeadline<R>(perform: (signal: AbortSignal) => Promise<R>, ms: number, graceMs = 0): Promise<R> {
  const abort = new AbortController();
  return new Promise<R>((resolve, reject) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      abort.abort(new Error('perform_timeout'));
      grace = setTimeout(() => reject(new PerformTimeoutError()), graceMs);
    }, ms);
    let started: Promise<R>;
    try {
      started = perform(abort.signal);
    } catch (err) {
      started = Promise.reject(err);
    }
    started.then(
      (value) => {
        clearTimeout(timer);
        clearTimeout(grace);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        clearTimeout(grace);
        reject(err);
      },
    );
  });
}
