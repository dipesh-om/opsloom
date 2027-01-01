import { isObject } from '../../common/is-object';
// Values `QueueHandler.finish` may return to ask the phase driver for something other than "done" (02 §3 Jobs;
// Rev 7b F2 `FinishRetry`, Rev 7b `FinishDead`; Track N Task 13d). In both cases the finish transaction COMMITS
// finish's own writes (the attempt's ledger row, `integration_calls` row, breaker record, history step) — unlike a
// throw from finish, which rolls everything back and is meant for bugs only.

/**
 * A recorded retry: `phase = 'failed'`, `attempts += 1`, the message re-sent after
 * `max(retryInSeconds, backoffSeconds(attempts))`; dead (`max_attempts`) at `jobs.max_attempts`. `retryInSeconds`
 * already carries an upstream `Retry-After` (`max(own hint, retryAfterSeconds(headers) ?? 0)`).
 */
export interface FinishRetry {
  retryInSeconds: number;
}

/**
 * The job is dead: `status = 'dead'`, `dead_reason = reason`, DLQ `DeadLetter`, and — unless `runOnFailure: false` —
 * the handler's `onDead` (where the action's `on_failure` policy runs).
 */
export interface FinishDead {
  reason: 'permanent' | 'reconcile_failed' | (string & {});
  /** Default true. */
  runOnFailure?: boolean;
}


/**
 * An object with a finite, non-negative numeric `retryInSeconds` and no other runner meaning (not also a `Reconcile`
 * or a `FinishDead`).
 */
export const isFinishRetry = (r: unknown): r is FinishRetry =>
  isObject(r) &&
  typeof r.retryInSeconds === 'number' &&
  Number.isFinite(r.retryInSeconds) &&
  r.retryInSeconds >= 0 &&
  !('reconcile' in r) &&
  !('reason' in r);

/**
 * Strict, so that an ordinary result that happens to carry a `reason` is never taken for a death sentence: an object
 * whose only keys are a non-empty string `reason` and an optional boolean `runOnFailure`.
 */
export const isFinishDead = (r: unknown): r is FinishDead =>
  isObject(r) &&
  typeof r.reason === 'string' &&
  r.reason.length > 0 &&
  (r.runOnFailure === undefined || typeof r.runOnFailure === 'boolean') &&
  Object.keys(r).every((k) => k === 'reason' || k === 'runOnFailure');
