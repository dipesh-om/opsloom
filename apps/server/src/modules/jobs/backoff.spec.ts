import { backoffSeconds } from './backoff';

// Track N Task 13c (Rev 7 H7): full-jitter capped backoff, random(0, min(3600, 5 × 2^attempt)) seconds.

describe('[platform] full-jitter backoff', () => {
  test('bounded by min(3600, 5·2^attempt)', () => {
    expect(backoffSeconds(1, () => 0.999)).toBe(9);
    expect(backoffSeconds(3, () => 0.5)).toBe(20);
    expect(backoffSeconds(20, () => 0.999)).toBe(3596);
  });

  test('can be 0 (full jitter)', () => expect(backoffSeconds(4, () => 0)).toBe(0));

  test('baseSeconds replaces 5 (PostAction.retry exponential)', () => {
    expect(backoffSeconds(2, () => 0.5, 10)).toBe(20);
    expect(backoffSeconds(30, () => 0.5, 10)).toBe(1800);
  });

  test('defaults to Math.random and stays within [0, cap) for every attempt', () => {
    for (let attempt = 0; attempt <= 15; attempt++) {
      const cap = Math.min(3600, 5 * 2 ** attempt);
      for (let i = 0; i < 50; i++) {
        const s = backoffSeconds(attempt);
        expect(Number.isInteger(s)).toBe(true);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThan(cap);
      }
    }
  });

  test('a huge attempt number does not overflow the cap', () => {
    expect(backoffSeconds(10_000, () => 0.999)).toBe(3596);
  });
});
