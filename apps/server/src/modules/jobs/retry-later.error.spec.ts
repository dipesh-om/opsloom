import { CircuitOpenError } from './circuit-open.error';
import { retryDelaySeconds } from './jobs.runner';
import { RetryLaterError } from './retry-later.error';

// Track N Task 13c (Rev 7 H7): RetryLaterError options, CircuitOpenError, and the runner's failure delay
// max(backoffSeconds(n), delaySeconds) — or exactly delaySeconds with replaceBackoff.

describe('[platform] RetryLaterError and CircuitOpenError', () => {
  test('defaults: counts as an attempt, max’d with the backoff', () => {
    const e = new RetryLaterError(12.2, 'upstream busy');
    expect(e).toBeInstanceOf(Error);
    expect(e).toMatchObject({ name: 'RetryLaterError', message: 'upstream busy', delaySeconds: 13, countsAsAttempt: true, replaceBackoff: false });
    expect(new RetryLaterError(-5).delaySeconds).toBe(0);
    expect(new RetryLaterError(Number.NaN).message).toBe('retry_later');
  });

  test('opts countsAsAttempt / replaceBackoff', () => {
    expect(new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false })).toMatchObject({ countsAsAttempt: false, replaceBackoff: false });
    expect(new RetryLaterError(7, undefined, { replaceBackoff: true })).toMatchObject({ countsAsAttempt: true, replaceBackoff: true, message: 'retry_later' });
  });

  test('CircuitOpenError: code circuit_open, no attempt consumed, message names the operation', () => {
    const e = new CircuitOpenError(45, 'erp.post');
    expect(e).toBeInstanceOf(RetryLaterError);
    expect(e).toMatchObject({ name: 'CircuitOpenError', code: 'circuit_open', message: 'circuit_open: erp.post', delaySeconds: 45, countsAsAttempt: false });
  });
});

describe('[platform] runner failure delay', () => {
  const hi = () => 0.999;
  test('a plain error: full-jitter backoff of the failure number', () => {
    expect(retryDelaySeconds(new Error('boom'), 1, hi)).toBe(9);
    expect(retryDelaySeconds(new Error('boom'), 3, () => 0.5)).toBe(20);
    expect(retryDelaySeconds(new Error('boom'), 4, () => 0)).toBe(0);
  });

  test('RetryLaterError: max(backoff, delaySeconds)', () => {
    expect(retryDelaySeconds(new RetryLaterError(600), 1, hi)).toBe(600);
    expect(retryDelaySeconds(new RetryLaterError(2), 3, hi)).toBe(39);
    expect(retryDelaySeconds(new CircuitOpenError(45, 'x'), 0, hi)).toBe(45);
  });

  test('replaceBackoff: exactly delaySeconds', () => {
    expect(retryDelaySeconds(new RetryLaterError(2, 'fixed', { replaceBackoff: true }), 3, hi)).toBe(2);
    expect(retryDelaySeconds(new RetryLaterError(0, 'fixed', { replaceBackoff: true }), 9, hi)).toBe(0);
  });

  test('clamped to the int range', () => {
    expect(retryDelaySeconds(new RetryLaterError(1e12), 1, hi)).toBe(2_147_483_647);
  });
});
