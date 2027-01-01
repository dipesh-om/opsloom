// Track H Task 8: the reconcile job's limits. `private.enqueue_payment_reconcile()` (0010_payments.sql) carries the first three as
// its parameter defaults; reconcile.spec.ts and the pgTAP file pin that the tick and the job agree on every boundary.

/** A request younger than this is left alone: its create call may still be running (and a webhook may be on its way). */
export const MIN_AGE_SECONDS = 120;
/** A request older than this is given up on (a Razorpay link lives at most ~183 days; Cashfree orders far less). */
export const HORIZON_DAYS = 190;
/** Lookups that told nothing, in a row, before a request is left for a person (one notice to the managers). */
export const MAX_ATTEMPTS = 10;

/** Requests one job looks at. */
export const BATCH_SIZE = 50;
/** The lease a job takes on its batch (`reconcile_after`), so an overlapping job or a redelivery skips it. */
export const LEASE_SECONDS = 600;
/** A `creating` request whose post-action `connector` job is younger than this is the job's to finish, not reconcile's. */
export const MAX_JOB_AGE_SECONDS = 24 * 3600;

const BACKOFF_BASE_SECONDS = 120;
export const BACKOFF_CAP_SECONDS = 6 * 3600;

/** The error backoff after `attempts` lookups that told nothing (1-based): 2 min, doubling, capped at 6 h. */
export function backoffSeconds(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * 2 ** Math.min(n - 1, 20));
}

/** A provider-throttled (429) lookup waits this long; no attempt is counted (the executor result carries no Retry-After). */
export const THROTTLE_BACKOFF_SECONDS = 300;

/** How long a request that answered normally waits for the next poll, by its age: 5 min under an hour, 30 min under a day, 3 h after. */
export function pollSeconds(ageSeconds: number): number {
  if (ageSeconds < 3600) return 300;
  if (ageSeconds < 24 * 3600) return 1800;
  return 3 * 3600;
}

/** An unpaid `created` request is expired by the sweep this long after its `expires_at` (the provider's own clock may differ). */
export const EXPIRY_GRACE_SECONDS = 300;
