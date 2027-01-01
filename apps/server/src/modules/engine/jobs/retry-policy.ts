import type { PostAction } from '@wb/types';
import { backoffSeconds } from '../../jobs/backoff';
import type { FinishRetry } from '../../jobs/finish-retry';
import { RetryLaterError } from '../../jobs/retry-later.error';

// Task 6b (Rev 7 H7, Rev 7b F2): how a post-action's `retry` policy turns into N's retry vocabulary. Pure.
// `n` is the failure number (`jobs.attempts + 1`); `retryAfter` comes from `retryAfterSeconds(headers)` (N) or O's
// `CallOutcome.retryAfterSeconds`. A null policy defers to N's runner, which applies `max(backoffSeconds(n), retryAfter)`.

type RetryPolicy = PostAction['retry'];

/**
 * The delay a policy asks for, or null for the default policy (N's backoff decides). Only the exponential jitter is
 * capped (3600, in `backoffSeconds`); a fixed `baseSeconds` or a Retry-After above 3600 is not (matches spec and N).
 */
function policyDelay(n: number, retryAfter: number | null, policy: RetryPolicy): number | null {
  if (!policy) return null;
  const floor = retryAfter ?? 0;
  return policy.backoff === 'fixed'
    ? Math.max(policy.baseSeconds, floor)
    : Math.max(backoffSeconds(n, Math.random, policy.baseSeconds), floor);
}

/** A retry to throw (before anything worth recording exists, or from perform). `message` becomes `jobs.last_error`. */
export function policyRetry(n: number, retryAfter: number | null, policy: RetryPolicy, message?: string): RetryLaterError {
  const delay = policyDelay(n, retryAfter, policy);
  return delay === null
    ? new RetryLaterError(retryAfter ?? 0, message)
    : new RetryLaterError(delay, message, { replaceBackoff: true });
}

/** The same maths as `policyRetry`, returned from `finish` as a recorded retry (its writes commit). */
export function policyRetryIn(n: number, retryAfter: number | null, policy: RetryPolicy): FinishRetry {
  return { retryInSeconds: policyDelay(n, retryAfter, policy) ?? retryAfter ?? 0 };
}
