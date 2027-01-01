/** Options of a `RetryLaterError` (02 §3 Jobs, Rev 7 reconcile; Track N Task 13c). */
export interface RetryLaterOptions {
  /**
   * Default true. `false` (a capacity pause, an open breaker): the retry does not consume an attempt — the runner
   * re-sends the message as a fresh copy and deletes the claimed one, `jobs.attempts` stays, it never dead-letters for it.
   */
  countsAsAttempt?: boolean;
  /** Default false. `true`: wait exactly `delaySeconds`, not `max(backoffSeconds(n), delaySeconds)`. */
  replaceBackoff?: boolean;
}

/**
 * Thrown by a queue handler to retry the message after at least `delaySeconds` (02 §3 Jobs, C1/N-5; Rev 7 H7): the
 * runner waits `max(backoffSeconds(n), delaySeconds)` (`n` = the failure number), or exactly `delaySeconds` with
 * `replaceBackoff`. It counts as a failed attempt unless `countsAsAttempt: false`. A performer that got an upstream
 * `Retry-After` throws `new RetryLaterError(retryAfterSeconds(headers) ?? 0)`.
 */
export class RetryLaterError extends Error {
  readonly delaySeconds: number;
  readonly countsAsAttempt: boolean;
  readonly replaceBackoff: boolean;

  constructor(delaySeconds: number, message = 'retry_later', opts: RetryLaterOptions = {}) {
    super(message);
    this.name = 'RetryLaterError';
    // whole seconds (the delay is whole seconds); a negative or non-finite delay means "now"
    this.delaySeconds = Number.isFinite(delaySeconds) && delaySeconds > 0 ? Math.ceil(delaySeconds) : 0;
    this.countsAsAttempt = opts.countsAsAttempt ?? true;
    this.replaceBackoff = opts.replaceBackoff ?? false;
  }
}
