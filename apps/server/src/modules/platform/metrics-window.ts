/** A point-in-time read of the cumulative counters the metrics snapshot needs (aggregate, no labels beyond bucket bounds). */
export interface Totals {
  at: number;
  requests: number;
  errors5xx: number;
  jobsDone: number;
  jobsRetry: number;
  /** Cumulative request-duration histogram counts by upper bound in seconds (summed over routes). */
  buckets: Map<number, number>;
  durationCount: number;
}

export interface WindowRates {
  requestsPerMinute: number;
  errorRate5xx: number;
  p95Ms: number;
  donePerMinute: number;
  retriesPerMinute: number;
}

interface MetricJson {
  name: string;
  values: { metricName?: string; labels: Partial<Record<string, string | number>>; value: number }[];
}

const sum = (m: MetricJson | undefined, pick: (l: Partial<Record<string, string | number>>) => boolean = () => true): number =>
  (m?.values ?? []).filter((v) => pick(v.labels)).reduce((a, v) => a + v.value, 0);

/** Reads the totals from `registry.getMetricsAsJSON()`. */
export function totalsOf(json: readonly MetricJson[], at: number): Totals {
  const by = (name: string): MetricJson | undefined => json.find((m) => m.name === name);
  const requests = by('wb_http_requests_total');
  const jobs = by('wb_jobs_total');
  const dur = by('wb_http_request_duration_seconds');
  const buckets = new Map<number, number>();
  for (const v of dur?.values ?? []) {
    if (!v.metricName?.endsWith('_bucket')) continue;
    const le = v.labels.le === '+Inf' ? Infinity : Number(v.labels.le);
    buckets.set(le, (buckets.get(le) ?? 0) + v.value);
  }
  return {
    at,
    requests: sum(requests),
    errors5xx: sum(requests, (l) => String(l.status).startsWith('5')),
    jobsDone: sum(jobs, (l) => l.outcome === 'done'),
    jobsRetry: sum(jobs, (l) => l.outcome === 'retry'),
    buckets,
    durationCount: (dur?.values ?? []).filter((v) => v.metricName?.endsWith('_count')).reduce((a, v) => a + v.value, 0),
  };
}

/** Rates between two reads: per minute, the 5xx share of requests, and the p95 latency from the histogram delta. */
export function windowRates(prev: Totals, cur: Totals): WindowRates {
  const minutes = Math.max(cur.at - prev.at, 1000) / 60_000;
  const reqs = Math.max(cur.requests - prev.requests, 0);
  const perMin = (n: number): number => Math.round((Math.max(n, 0) / minutes) * 1000) / 1000;
  const count = Math.max(cur.durationCount - prev.durationCount, 0);
  let p95Ms = 0;
  if (count > 0) {
    const bounds = [...cur.buckets.keys()].sort((a, b) => a - b);
    const finite = bounds.filter(Number.isFinite);
    const top = finite.length ? finite[finite.length - 1] : 0;
    for (const le of bounds) {
      if ((cur.buckets.get(le) ?? 0) - (prev.buckets.get(le) ?? 0) >= 0.95 * count) {
        p95Ms = Math.round((Number.isFinite(le) ? le : top) * 1000);
        break;
      }
    }
  }
  return {
    requestsPerMinute: perMin(reqs),
    errorRate5xx: reqs > 0 ? Math.round((Math.max(cur.errors5xx - prev.errors5xx, 0) / reqs) * 10_000) / 10_000 : 0,
    p95Ms,
    donePerMinute: perMin(cur.jobsDone - prev.jobsDone),
    retriesPerMinute: perMin(cur.jobsRetry - prev.jobsRetry),
  };
}

const KEEP_MS = 10 * 60_000;
export const BASELINE_MS = 60_000;
const PUSH_EVERY_MS = 5_000;

/** The reference read for the rates: the newest snapshot at least a minute old, else the oldest one, else `fallback`. */
export function pickBaseline(snapshots: readonly Totals[], now: number, fallback: Totals): Totals {
  return [...snapshots].reverse().find((s) => now - s.at >= BASELINE_MS) ?? snapshots[0] ?? fallback;
}

/** The ring after a read: `cur` is added when the ring is empty or the last entry is 5 s old, and entries older than 10 min leave. */
export function nextSnapshots(snapshots: readonly Totals[], cur: Totals, now: number): Totals[] {
  const last = snapshots[snapshots.length - 1];
  const pushed = last === undefined || now - last.at >= PUSH_EVERY_MS ? [...snapshots, cur] : [...snapshots];
  return pushed.filter((s) => now - s.at <= KEEP_MS);
}
