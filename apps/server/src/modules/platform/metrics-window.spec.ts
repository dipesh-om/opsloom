import { type Totals, nextSnapshots, pickBaseline, totalsOf, windowRates } from './metrics-window';

const base: Totals = { at: 0, requests: 0, errors5xx: 0, jobsDone: 0, jobsRetry: 0, buckets: new Map(), durationCount: 0 };

describe('[platform-admin] metrics window', () => {
  test('totalsOf reads the request, 5xx, job and latency series from the registry JSON', () => {
    const t = totalsOf(
      [
        { name: 'wb_http_requests_total', values: [{ labels: { status: '200' }, value: 8 }, { labels: { status: '503' }, value: 2 }] },
        { name: 'wb_jobs_total', values: [{ labels: { outcome: 'done' }, value: 5 }, { labels: { outcome: 'retry' }, value: 1 }, { labels: { outcome: 'dead' }, value: 1 }] },
        {
          name: 'wb_http_request_duration_seconds',
          values: [
            { metricName: 'wb_http_request_duration_seconds_bucket', labels: { le: 0.1, route: '/a' }, value: 6 },
            { metricName: 'wb_http_request_duration_seconds_bucket', labels: { le: 0.1, route: '/b' }, value: 2 },
            { metricName: 'wb_http_request_duration_seconds_bucket', labels: { le: '+Inf', route: '/a' }, value: 8 },
            { metricName: 'wb_http_request_duration_seconds_bucket', labels: { le: '+Inf', route: '/b' }, value: 2 },
            { metricName: 'wb_http_request_duration_seconds_count', labels: { route: '/a' }, value: 8 },
            { metricName: 'wb_http_request_duration_seconds_count', labels: { route: '/b' }, value: 2 },
          ],
        },
      ],
      1000,
    );
    expect(t).toMatchObject({ at: 1000, requests: 10, errors5xx: 2, jobsDone: 5, jobsRetry: 1, durationCount: 10 });
    expect(t.buckets.get(0.1)).toBe(8);
  });

  test('rates are per minute over the window; error rate is a fraction; p95 comes from the bucket delta', () => {
    const cur: Totals = {
      at: 120_000,
      requests: 100,
      errors5xx: 5,
      jobsDone: 60,
      jobsRetry: 6,
      durationCount: 100,
      buckets: new Map([[0.05, 90], [0.5, 100], [Infinity, 100]]),
    };
    const r = windowRates(base, cur);
    expect(r).toEqual({ requestsPerMinute: 50, errorRate5xx: 0.05, p95Ms: 500, donePerMinute: 30, retriesPerMinute: 3 });
  });

  test('no traffic gives zeros, never NaN', () => {
    expect(windowRates(base, { ...base, at: 60_000 })).toEqual({ requestsPerMinute: 0, errorRate5xx: 0, p95Ms: 0, donePerMinute: 0, retriesPerMinute: 0 });
  });

  test('a counter reset (restart) between reads clamps every rate to zero instead of going negative', () => {
    const prev: Totals = { ...base, at: 0, requests: 500, errors5xx: 50, jobsDone: 300, jobsRetry: 30, durationCount: 500, buckets: new Map([[0.1, 400], [Infinity, 500]]) };
    const cur: Totals = { ...base, at: 60_000, requests: 10, errors5xx: 1, jobsDone: 5, jobsRetry: 0, durationCount: 10, buckets: new Map([[0.1, 8], [Infinity, 10]]) };
    expect(windowRates(prev, cur)).toEqual({ requestsPerMinute: 0, errorRate5xx: 0, p95Ms: 0, donePerMinute: 0, retriesPerMinute: 0 });
  });

  describe('snapshot ring', () => {
    const at = (n: number): Totals => ({ ...base, at: n });
    const fallback = at(-1);

    test('a read is pushed only when the ring is empty or the last entry is at least 5 s old', () => {
      expect(nextSnapshots([], at(1000), 1000)).toEqual([at(1000)]);
      expect(nextSnapshots([at(1000)], at(5999), 5999)).toEqual([at(1000)]);
      expect(nextSnapshots([at(1000)], at(6000), 6000)).toEqual([at(1000), at(6000)]);
    });

    test('entries older than 10 minutes are trimmed, the boundary stays', () => {
      const ring = [at(0), at(1000), at(300_000)];
      expect(nextSnapshots(ring, at(600_000), 600_000).map((s) => s.at)).toEqual([0, 1000, 300_000, 600_000]);
      expect(nextSnapshots(ring, at(600_001), 600_001).map((s) => s.at)).toEqual([1000, 300_000, 600_001]);
    });

    test('the baseline is the newest entry at least 60 s old, else the oldest, else the fallback', () => {
      const ring = [at(0), at(30_000), at(70_000), at(100_000)];
      expect(pickBaseline(ring, 130_000, fallback).at).toBe(70_000);
      expect(pickBaseline(ring, 100_000, fallback).at).toBe(30_000);
      expect(pickBaseline(ring, 110_000, fallback).at).toBe(30_000);
      expect(pickBaseline(ring, 50_000, fallback).at).toBe(0);
      expect(pickBaseline([], 50_000, fallback)).toBe(fallback);
    });
  });
});
