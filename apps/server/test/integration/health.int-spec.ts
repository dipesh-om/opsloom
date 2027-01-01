import { type QueueMessage, uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { MetricsService } from '../../src/modules/health/metrics.service';
import { QueueConsumer, type QueueHandler } from '../../src/modules/jobs/consumer.decorator';
import { DeadJobError } from '../../src/modules/jobs/dead-job.error';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { BullmqTransport } from '../../src/modules/jobs/bullmq-transport';

import { DLQ_OF, QUEUE_OF_KIND, type QueueName } from '../../src/modules/jobs/queues';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { purgeOutbox } from '../support/outbox';
import { SEED } from '../support/tokens';

describe('[platform] health', () => {
  let t: TestApp;
  let http: TestApp['http'];
  beforeAll(async () => {
    t = await createTestApp();
    http = t.http;
  });
  afterAll(() => t?.close());

  test('GET /health is public', async () => {
    const r = await http.get('/health');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok' });
  });
  test('GET /health/ready checks the database', async () => {
    const r = await http.get('/health/ready');
    expect(r.status).toBe(200);
    expect(r.body.db).toBe('ok');
  });
  test('a 2 MB body is refused with payload_too_large', async () => {
    const r = await http.post('/v1/workspaces').send({ name: 'x'.repeat(2_000_000) });
    expect(r.status).toBe(413);
    expect(r.body.code).toBe('payload_too_large');
  });
  test('x-request-id is echoed, or generated when absent', async () => {
    expect((await http.get('/health').set('x-request-id', 'abc')).headers['x-request-id']).toBe('abc');
    expect((await http.get('/health')).headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

// Track N Task 12: readiness queues check and GET /metrics. The job metrics run on a queue of their own
// (`wb_test_health`, created here and dropped in afterAll) so no other suite's queue or consumer interferes.

// the otherwise idle outbox queue (queues are implicit now, the outbox only accepts its five names)
const HEALTH_QUEUE = 'wb_platform' as QueueName;

@QueueConsumer(HEALTH_QUEUE, { kinds: ['test.health'] })
class HealthTestConsumer implements QueueHandler {
  mode: 'ok' | 'dead' | 'throw' = 'ok';
  async handle(): Promise<unknown> {
    if (this.mode === 'dead') throw new DeadJobError('health test');
    if (this.mode === 'throw') throw new Error('transient');
    return { ok: true };
  }
}

const withQueues = (extra: Record<string, string>): JobsConfig => ({
  ...DEFAULT_JOBS_CONFIG,
  routes: { ...QUEUE_OF_KIND, ...extra },
  dlqOf: { ...DLQ_OF, ...Object.fromEntries(Object.values(extra).map((q) => [q, 'wb_dlq'])) },
});

describe('[platform] readiness and metrics', () => {
  let t: TestApp;
  let http: TestApp['http'];
  beforeAll(async () => {
    t = await createTestApp();
    http = t.http;
  });
  afterAll(() => t?.close());

  test('/health/ready reports db and redis ok', async () => {
    const r = await http.get('/health/ready');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ db: 'ok', redis: 'ok' });
  });

  test('/metrics is public Prometheus text with route patterns, not raw paths', async () => {
    await as('carol').get(`/v1/workspaces/${SEED.ws.acme}/me`).expect(200);
    const r = await http.get('/metrics');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/plain;/);
    expect(r.headers['content-type']).toContain('version=0.0.4');
    const t = r.text;
    expect(t).toMatch(/wb_http_requests_total\{method="GET",route="\/v1\/workspaces\/:ws\/me",status="200"\} \d+/);
    expect(t).toMatch(/wb_http_request_duration_seconds_bucket\{le="[^"]+",method="GET",route="\/v1\/workspaces\/:ws\/me"\} \d+/);
    expect(t).not.toContain(SEED.ws.acme);
    expect(t).toContain('process_cpu_user_seconds_total');
  });

  test('guard rejections and unmatched paths are counted without raw paths', async () => {
    await http.get(`/v1/workspaces/${SEED.ws.globex}/me`).expect(401);
    await http.get('/no/such/route/xyz123').expect(404);
    const t = (await http.get('/metrics')).text;
    expect(t).toMatch(/wb_http_requests_total\{method="GET",route="\/v1\/workspaces\/:ws\/me",status="401"\} \d+/);
    expect(t).toMatch(/wb_http_requests_total\{method="GET",route="unmatched",status="404"\} \d+/);
    expect(t).not.toContain(SEED.ws.globex);
    expect(t).not.toContain('xyz123');
  });

  test('queue depth is exported for the real queues', async () => {
    const t = (await http.get('/metrics')).text;
    for (const q of ['wb_jobs', 'wb_events', 'inflow_jobs', 'wb_maintenance', 'wb_platform']) {
      expect(t).toMatch(new RegExp(`wb_queue_depth\\{queue="${q}"\\} \\d+`));
    }
  });
});

describe('[platform] readiness with Redis down', () => {
  let t: TestApp;
  beforeAll(async () => {
    const transport = new BullmqTransport();
    transport.ping = () => Promise.reject(new Error('redis down'));
    t = await createTestApp({ providers: [{ provide: BullmqTransport, useValue: transport }] });
  });
  afterAll(() => t?.close());

  test('/health/ready is 503 not_ready when Redis does not answer', async () => {
    const r = await t.http.get('/health/ready');
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('not_ready');
    expect(r.body.details).toEqual({ db: 'ok', redis: 'down' });
  });
});

describe('[platform] job metrics', () => {
  let t: TestApp;
  let ws: string;
  const handler = new HealthTestConsumer();

  const send = async () => {
    const db = t.app.get(DbService);
    const jobs = t.app.get(JobsService);
    const m: QueueMessage = { workspaceId: ws, kind: 'test.health', jobId: uuidv7(), idempotencyKey: uuidv7(), depth: 0, rootRunId: null, payload: {} };
    await adminSql(`insert into public.jobs (workspace_id, id, kind, queue, idempotency_key) values ($1, $2, $3, $4, $5)`, [
      ws, m.jobId, m.kind, HEALTH_QUEUE, m.idempotencyKey,
    ]);
    await db.withWorker(ws, 'req-health', (tx) => jobs.enqueue(tx, m));
  };

  beforeAll(async () => {
    await purgeOutbox(HEALTH_QUEUE);
    t = await createTestApp({
      providers: [
        { provide: JOBS_CONFIG, useValue: withQueues({ 'test.health': HEALTH_QUEUE }) },
        { provide: HealthTestConsumer, useValue: handler },
      ],
    });
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await t?.close();
    await purgeOutbox(HEALTH_QUEUE);
    await adminSql(`delete from public.dead_letters where source_queue = $1`, [HEALTH_QUEUE]);
    await dropCreatedWorkspaces();
    await closeAdminSql();
  });

  test('queue depth and job outcomes are exported', async () => {
    await send();
    await send();
    t.app.get(MetricsService).invalidateDbGauges(); // the DB gauges are cached 5 s
    let text = (await t.http.get('/metrics')).text;
    expect(text).toContain(`wb_queue_depth{queue="${HEALTH_QUEUE}"} 2`);

    await drainQueue(HEALTH_QUEUE, { ignoreDelay: true });
    await send();
    handler.mode = 'dead';
    await drainQueue(HEALTH_QUEUE, { ignoreDelay: true });
    t.app.get(MetricsService).invalidateDbGauges();
    text = (await t.http.get('/metrics')).text;
    expect(text).toContain(`wb_queue_depth{queue="${HEALTH_QUEUE}"} 0`);
    expect(text).toContain(`wb_jobs_total{queue="${HEALTH_QUEUE}",kind="test.health",outcome="done"} 2`);
    expect(text).toContain(`wb_jobs_total{queue="${HEALTH_QUEUE}",kind="test.health",outcome="dead"} 1`);
    expect(text).not.toContain(ws);
  });

  test('a retried failure counts as outcome "retry"', async () => {
    handler.mode = 'throw';
    await send();
    await drainQueue(HEALTH_QUEUE, { ignoreDelay: true, maxRounds: 1 });
    const text = (await t.http.get('/metrics')).text;
    expect(text).toContain(`wb_jobs_total{queue="${HEALTH_QUEUE}",kind="test.health",outcome="retry"} 1`);
  });
});
