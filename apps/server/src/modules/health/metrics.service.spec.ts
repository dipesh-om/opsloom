import { EventEmitter } from 'node:events';
import { Registry } from 'prom-client';
import type { Pool } from 'pg';
import type { DbService } from '../../db/db.service';
import type { ReplicaRouter } from '../../db/replica-router';
import { DEFAULT_JOBS_CONFIG } from '../jobs/jobs.config';
import { httpRouteLabel, MetricsMiddleware } from './metrics.interceptor';
import { MetricsService } from './metrics.service';

// Track N Task 12: the shared Prometheus registry and the HTTP metrics middleware (the /metrics route and the
// queue-depth collector are covered end to end in test/integration/health.int-spec.ts). Task 12a's replica-routing
// metrics are covered by replica_routing.int-spec.ts.

const failingDb = { withQueue: () => Promise.reject(new Error('db down')), addMetricsSink: () => () => undefined } as unknown as DbService;
const noReplicas = { status: () => [] } as unknown as ReplicaRouter<Pool>;
const make = () => new MetricsService(new Registry(), failingDb, { ...DEFAULT_JOBS_CONFIG }, noReplicas);

describe('[platform] MetricsService', () => {
  test('exports prom-client default process metrics', async () => {
    const text = await make().metrics();
    expect(text).toContain('process_cpu_user_seconds_total');
    expect(text).toContain('nodejs_heap_size_used_bytes');
  });

  test('jobOutcome counts wb_jobs_total{queue,kind,outcome}', async () => {
    const m = make();
    m.jobOutcome('wb_jobs', 'invoke', 'done');
    m.jobOutcome('wb_jobs', 'invoke', 'done');
    m.jobOutcome('wb_jobs', 'invoke', 'dead');
    const text = await m.metrics();
    expect(text).toContain('wb_jobs_total{queue="wb_jobs",kind="invoke",outcome="done"} 2');
    expect(text).toContain('wb_jobs_total{queue="wb_jobs",kind="invoke",outcome="dead"} 1');
  });

  test('httpRequest counts requests and observes the duration histogram', async () => {
    const m = make();
    m.httpRequest('GET', '/v1/workspaces/:ws/me', 200, 0.012);
    const text = await m.metrics();
    expect(text).toContain('wb_http_requests_total{method="GET",route="/v1/workspaces/:ws/me",status="200"} 1');
    expect(text).toContain('wb_http_request_duration_seconds_count{method="GET",route="/v1/workspaces/:ws/me"} 1');
  });

  test('failing database collectors do not break the scrape', async () => {
    const text = await make().metrics();
    expect(text).toContain('# TYPE wb_queue_depth gauge');
    expect(text).not.toMatch(/^wb_queue_depth\{/m);
    expect(text).toContain('# TYPE wb_queue_paused_workspaces gauge');
  });

  test('backpressure counts wb_queue_backpressure_total{producer} (Task 13e)', async () => {
    const m = make();
    m.backpressure('bulk');
    expect(await m.metrics()).toContain('wb_queue_backpressure_total{producer="bulk"} 1');
  });

  test('onDeadFailed counts wb_job_on_dead_failed_total{queue} (an onDead that failed every retry)', async () => {
    const m = make();
    m.onDeadFailed('wb_jobs');
    m.onDeadFailed('wb_jobs');
    m.onDeadFailed('inflow_jobs');
    const text = await m.metrics();
    expect(text).toContain('wb_job_on_dead_failed_total{queue="wb_jobs"} 2');
    expect(text).toContain('wb_job_on_dead_failed_total{queue="inflow_jobs"} 1');
  });

  test('counter/gauge/histogram are get-or-create on the one registry (Task 13e registers into it)', async () => {
    const m = make();
    const a = m.counter({ name: 'wb_test_total', help: 'test', labelNames: ['producer'] as const });
    const b = m.counter({ name: 'wb_test_total', help: 'test', labelNames: ['producer'] as const });
    expect(a).toBe(b);
    a.inc({ producer: 'bulk' });
    let collected = 0;
    m.gauge({
      name: 'wb_test_gauge',
      help: 'test',
      labelNames: ['queue'] as const,
      async collect() {
        collected++;
        this.set({ queue: 'q' }, 3);
      },
    });
    const h = m.histogram({ name: 'wb_test_seconds', help: 'test', buckets: [1] });
    expect(m.histogram({ name: 'wb_test_seconds', help: 'test' })).toBe(h);
    const text = await m.metrics();
    expect(text).toContain('wb_test_total{producer="bulk"} 1');
    expect(text).toContain('wb_test_gauge{queue="q"} 3');
    expect(collected).toBe(1);
    expect(m.registry.getSingleMetric('wb_test_total')).toBe(a);
  });

  test('get-or-create refuses a name already registered as another metric type', () => {
    const m = make();
    m.counter({ name: 'wb_clash', help: 'x' });
    expect(() => m.gauge({ name: 'wb_clash', help: 'x' })).toThrow(/wb_clash/);
  });
});

describe('[platform] HTTP metrics middleware', () => {
  type FakeReq = { method: string; originalUrl: string; baseUrl?: string; route?: { path: string } };
  /** `matched`: the controller route Express assigns to `req.route` after the middleware (none → Nest's 404). */
  const run = (req: FakeReq, status: number, matched?: { path: string }) => {
    const m = make();
    const res = Object.assign(new EventEmitter(), { statusCode: status });
    let nexted = false;
    new MetricsMiddleware(m).use(req as never, res as never, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
    if (matched) req.route = matched;
    res.emit('finish');
    return m.metrics();
  };

  test('labels the matched route pattern, never the raw URL', async () => {
    const text = await run(
      { method: 'GET', originalUrl: '/v1/workspaces/0199aaaa-0000-7000-8000-000000000001/me', baseUrl: '', route: { path: '/{*path}' } },
      200,
      { path: '/v1/workspaces/:ws/me' },
    );
    expect(text).toContain('wb_http_requests_total{method="GET",route="/v1/workspaces/:ws/me",status="200"} 1');
    expect(text).not.toContain('0199aaaa');
  });

  test('an unmatched request (req.route still the middleware\'s own catch-all) is labelled "unmatched"', async () => {
    const text = await run({ method: 'GET', originalUrl: '/nope/123', route: { path: '/{*path}' } }, 404);
    expect(text).toContain('wb_http_requests_total{method="GET",route="unmatched",status="404"} 1');
    expect(text).not.toContain('/nope/123');
  });

  test('httpRouteLabel joins a router base url with the route path', () => {
    expect(httpRouteLabel({ baseUrl: '/v1', route: { path: '/workspaces/:ws' } } as never)).toBe('/v1/workspaces/:ws');
    expect(httpRouteLabel({ route: { path: /regex/ } } as never)).toBe('unmatched');
  });
});

// (Track N review) /metrics is public: the DB-derived gauges are cached for 5 s and shared by concurrent scrapes.
describe('[platform] MetricsService DB gauge cache', () => {
  function makeCounting() {
    let calls = 0;
    let fail = false;
    let depth = 3;
    let release: (() => void) | null = null;
    let gate: Promise<void> | null = null;
    // withQueue's callback is bypassed: the fake returns what the service's mapping would (`[name, n][]`)
    const db = {
      addMetricsSink: () => () => undefined,
      withQueue: async (label: string) => {
        if (label === 'metrics:platform') return []; // (Track X) the platform series have their own read; not part of this cache
        calls++;
        if (gate) await gate;
        if (fail) throw new Error('db down');
        return label === 'metrics:queue-depth' ? [['wb_jobs', depth]] : [['wb_jobs', 2]];
      },
    } as unknown as DbService;
    let t = 1_000;
    const m = new MetricsService(new Registry(), db, { ...DEFAULT_JOBS_CONFIG }, noReplicas, () => t);
    return {
      m,
      calls: () => calls,
      advance: (ms: number) => (t += ms),
      setFail: (v: boolean) => (fail = v),
      setDepth: (v: number) => (depth = v),
      hold: () => {
        gate = new Promise<void>((r) => (release = r));
      },
      open: () => {
        release?.();
        gate = null;
      },
    };
  }

  test('a second scrape within 5 s does not query the database; after 5 s it does', async () => {
    const h = makeCounting();
    await h.m.metrics();
    const first = h.calls();
    expect(first).toBe(2);
    h.setDepth(9);
    h.advance(4_999);
    expect(await h.m.metrics()).toContain('wb_queue_depth{queue="wb_jobs"} 3');
    expect(h.calls()).toBe(first);
    h.advance(2);
    expect(await h.m.metrics()).toContain('wb_queue_depth{queue="wb_jobs"} 9');
    expect(h.calls()).toBe(first * 2);
  });

  test('concurrent scrapes share one in-flight collection', async () => {
    const h = makeCounting();
    h.hold();
    const scrapes = [h.m.metrics(), h.m.metrics(), h.m.metrics()];
    await new Promise((r) => setImmediate(r));
    h.open();
    await Promise.all(scrapes);
    expect(h.calls()).toBe(2); // one metrics_all + one queue_paused_workspaces, not 3 x 2
  });

  test('a failed refresh keeps serving the last values and does not fail the scrape', async () => {
    const h = makeCounting();
    await h.m.metrics();
    h.setFail(true);
    h.advance(6_000);
    const text = await h.m.metrics();
    expect(text).toContain('wb_queue_depth{queue="wb_jobs"} 3');
    expect(text).toContain('wb_queue_paused_workspaces{queue="wb_jobs"} 2');
  });
});
