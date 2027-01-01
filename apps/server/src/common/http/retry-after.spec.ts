import { rateLimitRetrySeconds, retryAfterSeconds, retryDelaySeconds } from './retry-after';

// Track N Task 13c (Rev 7 H7): upstream Retry-After as delta seconds or HTTP date, clamped 0–3600; invalid → null.

describe('[platform] Retry-After', () => {
  test('delta seconds, HTTP date, clamp, invalid', () => {
    expect(retryAfterSeconds({ 'retry-after': '120' })).toBe(120);
    expect(retryAfterSeconds({ 'retry-after': new Date(Date.now() + 30_000).toUTCString() })).toBeGreaterThanOrEqual(29);
    expect(retryAfterSeconds({ 'retry-after': '99999' })).toBe(3600);
    expect(retryAfterSeconds({ 'retry-after': 'soon' })).toBeNull();
  });

  test('HTTP date relative to the given now; a past date clamps to 0', () => {
    const now = new Date('2026-09-28T10:00:00Z');
    expect(retryAfterSeconds({ 'retry-after': 'Mon, 28 Sep 2026 10:01:30 GMT' }, now)).toBe(90);
    expect(retryAfterSeconds({ 'retry-after': 'Mon, 28 Sep 2026 09:00:00 GMT' }, now)).toBe(0);
    expect(retryAfterSeconds({ 'retry-after': 'Mon, 28 Sep 2026 20:00:00 GMT' }, now)).toBe(3600);
  });

  test('header name is case-insensitive and the value is trimmed', () => {
    expect(retryAfterSeconds({ 'Retry-After': ' 7 ' })).toBe(7);
    expect(retryAfterSeconds({ 'RETRY-AFTER': '0' })).toBe(0);
  });

  test('missing, empty, negative, fractional and non-numeric values are null', () => {
    expect(retryAfterSeconds({})).toBeNull();
    expect(retryAfterSeconds({ 'retry-after': '' })).toBeNull();
    expect(retryAfterSeconds({ 'retry-after': '-5' })).toBeNull();
    expect(retryAfterSeconds({ 'retry-after': '1.5' })).toBeNull();
    expect(retryAfterSeconds({ 'retry-after': '12abc' })).toBeNull();
  });
});

// Track H Task 6: Cashfree answers 429 with `x-ratelimit-retry` (seconds; UNVERIFIED unit, A7).
describe('[platform] x-ratelimit-retry', () => {
  test('integer seconds, case-insensitive, clamped; junk and fractions are null', () => {
    expect(rateLimitRetrySeconds({ 'x-ratelimit-retry': '30' })).toBe(30);
    expect(rateLimitRetrySeconds({ 'X-RateLimit-Retry': ' 7 ' })).toBe(7);
    expect(rateLimitRetrySeconds({ 'x-ratelimit-retry': '99999' })).toBe(3600);
    for (const v of ['', '-1', '1.5', 'soon']) expect(rateLimitRetrySeconds({ 'x-ratelimit-retry': v })).toBeNull();
    expect(rateLimitRetrySeconds({})).toBeNull();
  });

  test('retryDelaySeconds takes the larger of the two headers', () => {
    expect(retryDelaySeconds({ 'retry-after': '10', 'x-ratelimit-retry': '40' })).toBe(40);
    expect(retryDelaySeconds({ 'retry-after': '90', 'x-ratelimit-retry': '40' })).toBe(90);
    expect(retryDelaySeconds({ 'x-ratelimit-retry': '5' })).toBe(5);
    expect(retryDelaySeconds({ 'retry-after': '8' })).toBe(8);
    expect(retryDelaySeconds({})).toBeNull();
  });
});
