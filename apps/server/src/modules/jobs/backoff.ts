// Retry backoff for jobs (Rev 7 H7, Track N Task 13c; frozen in 02 §3 Jobs, Rev 7 reconcile).
// Full jitter, capped: a uniformly random delay in [0, min(3600, baseSeconds × 2^attempt)) seconds, so retries of many
// jobs that failed together spread out instead of hammering the upstream in lock-step.

/** The largest delay the backoff ever returns (one hour). */
const MAX_BACKOFF_SECONDS = 3600;

/**
 * The delay before retrying after failure number `attempt`: `Math.floor(rand() * Math.min(3600, baseSeconds * 2 ** attempt))`.
 * `baseSeconds` (default 5) serves D's `PostAction.retry` `exponential` policy. `rand` is injectable for tests.
 */
export function backoffSeconds(attempt: number, rand: () => number = Math.random, baseSeconds = 5): number {
  return Math.floor(rand() * Math.min(MAX_BACKOFF_SECONDS, baseSeconds * 2 ** attempt));
}
