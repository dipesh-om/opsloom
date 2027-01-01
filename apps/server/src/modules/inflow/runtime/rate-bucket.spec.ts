import { InflowRateBucket, assertPerMinute, waitSecondsFor } from './rate-bucket';

// Track E Task 8: the per-connection token bucket. The atomic 60-concurrent-takes case runs on the database
// (inflow_core.int-spec.ts, "[inflow] rate bucket"); the pure parts are here.
describe('[inflow] rate bucket', () => {
  test('waitSecondsFor: seconds until one token is back, rounded up, at least 1', () => {
    expect(waitSecondsFor(0, 60)).toBe(1); // 60/min = 1 token per second
    expect(waitSecondsFor(0, 30)).toBe(2);
    expect(waitSecondsFor(0.5, 60)).toBe(1); // half a second, never 0: a re-send must not spin
    expect(waitSecondsFor(0, 1)).toBe(60);
    expect(waitSecondsFor(-3, 60)).toBe(4); // a deficit (concurrent takes) waits for the deficit too
  });

  test('perMinute must be a positive finite number', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => assertPerMinute(bad)).toThrow(/rate limit/i);
    expect(() => assertPerMinute(1)).not.toThrow();
    expect(() => assertPerMinute(0.5)).not.toThrow();
  });

  test('take validates before touching the database', async () => {
    await expect(new InflowRateBucket().take(null as never, 'ws', 'k', 0)).rejects.toThrow(/rate limit/i);
  });
});
