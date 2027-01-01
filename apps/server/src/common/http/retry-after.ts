// Upstream `Retry-After` parsing (Rev 7 H7, Track N Task 13c; frozen in 02 §3 Jobs, Rev 7 reconcile). Performers
// that got a Retry-After throw `new RetryLaterError(retryAfterSeconds(headers) ?? 0)`; the runner then waits
// max(backoff, Retry-After).

const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * The `Retry-After` header (RFC 9110 §10.2.3) in seconds: either delay-seconds (a non-negative integer) or an HTTP date
 * (relative to `now`). Clamped to 0–3600. Missing or invalid → `null`. The header name is matched case-insensitively.
 */
export function retryAfterSeconds(headers: Record<string, string>, now = new Date()): number | null {
  const raw = Object.entries(headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '') return null;
  let seconds: number;
  if (/^\d+$/.test(value)) {
    seconds = Number(value);
  } else {
    // An HTTP date always contains a letter (day/month name); bare numbers with junk ("12abc", "-5", "1.5") are invalid.
    if (!/[A-Za-z]/.test(value) || /^[-+\d.]/.test(value)) return null;
    const at = Date.parse(value);
    if (Number.isNaN(at)) return null;
    seconds = Math.ceil((at - now.getTime()) / 1000);
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, seconds));
}

/**
 * Cashfree's `x-ratelimit-retry` (Track H Task 6, assumption A7): the number of seconds to wait after a 429, a plain
 * non-negative integer. Clamped to 0-3600; missing or anything else (a date, junk, a fraction) is `null`.
 */
export function rateLimitRetrySeconds(headers: Record<string, string>): number | null {
  const raw = Object.entries(headers).find(([k]) => k.toLowerCase() === 'x-ratelimit-retry')?.[1];
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Number(raw.trim()));
}

/** The delay an upstream asked for: the larger of `Retry-After` and `x-ratelimit-retry`; null when it sent neither. */
export function retryDelaySeconds(headers: Record<string, string>, now = new Date()): number | null {
  const a = retryAfterSeconds(headers, now);
  const b = rateLimitRetrySeconds(headers);
  return a === null ? b : b === null ? a : Math.max(a, b);
}
