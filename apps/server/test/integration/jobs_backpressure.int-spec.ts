import { type QueueMessage, uuidv7 } from '@wb/types';
import { Client } from 'pg';
import { DbService } from '../../src/db/db.service';
import { MetricsService } from '../../src/modules/health/metrics.service';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { QUEUE_OF_KIND } from '../../src/modules/jobs/queues';
import { RetryLaterError } from '../../src/modules/jobs/retry-later.error';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';

// Spec §6.5: producers back off while a workspace's live outbox rows (pending + dispatched, every queue) are above
// QUEUE_DEPTH_PAUSE (here JOBS_CONFIG.queueDepthPause = 5). `bp.run` is routed to wb_jobs; nothing here delivers.

const originalQuery = Client.prototype.query;

const config: JobsConfig = {
  ...DEFAULT_JOBS_CONFIG,
  routes: { ...QUEUE_OF_KIND, 'bp.run': 'wb_jobs' },
  queueDepthPause: 5,
};

describe('[platform] queue backpressure', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;
  let ws: string;
  let other: string;

  // /metrics caches its DB gauges for 5 s; drop the cache so each scrape sees the state just written
  const scrape = () => {
    t.app.get(MetricsService).invalidateDbGauges();
    return t.http.get('/metrics');
  };

  async function enqueue(workspaceId: string, n: number, kind = 'bp.run'): Promise<void> {
    await db.withWorker(workspaceId, 'req-bp', async (tx) => {
      for (let i = 0; i < n; i++) {
        const m: QueueMessage = { workspaceId, kind, jobId: uuidv7(), idempotencyKey: uuidv7(), depth: 0, rootRunId: null, payload: {} };
        await jobs.enqueue(tx, m);
      }
    });
  }

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: JOBS_CONFIG, useValue: config }] });
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
    ws = (await makeWorkspace('alice')).id;
    other = (await makeWorkspace('bob')).id;
  });

  beforeEach(async () => {
    await adminSql(`delete from public.queue_outbox where workspace_id = any($1::uuid[])`, [[ws, other]]);
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  test('assertCapacity throws RetryLaterError(30) above QUEUE_DEPTH_PAUSE', async () => {
    await enqueue(ws, 6);
    const err = await jobs.assertCapacity(ws, { producer: 'inflow' }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RetryLaterError);
    expect(err).toMatchObject({ delaySeconds: 30, countsAsAttempt: false, message: 'queue_depth_pause' });
  });

  test('at the pause exactly, producers are not paused', async () => {
    await enqueue(ws, 5);
    await expect(jobs.assertCapacity(ws)).resolves.toBeUndefined();
  });

  test('assertCapacity counts the outbox, not a sample table or Redis', async () => {
    await enqueue(ws, 6);
    const seen: string[] = [];
    const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text;
      if (text) seen.push(text.replace(/\s+/g, ' '));
      return (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      await expect(jobs.assertCapacity(ws, { producer: 'engine' })).rejects.toBeInstanceOf(RetryLaterError);
    } finally {
      spy.mockRestore();
    }
    expect(seen.some((s) => s.includes('queue_outbox'))).toBe(true);
    expect(seen.filter((s) => /queue_depth_samples|pgmq/.test(s))).toEqual([]);
  });

  test('another workspace is not paused', async () => {
    await enqueue(ws, 6);
    await enqueue(other, 2);
    await expect(jobs.assertCapacity(ws)).rejects.toBeInstanceOf(RetryLaterError);
    await expect(jobs.assertCapacity(other)).resolves.toBeUndefined();
  });

  test('the pause adds up every queue of the workspace', async () => {
    await enqueue(ws, 3);
    await enqueue(ws, 3, 'row.created'); // another queue (wb_events), same workspace
    await expect(jobs.assertCapacity(ws)).rejects.toBeInstanceOf(RetryLaterError);
  });

  test('metrics expose paused workspaces and backpressure count without workspace ids', async () => {
    const counter = (text: string): number => Number(/wb_queue_backpressure_total\{producer="bulk"\} (\d+)/.exec(text)?.[1] ?? 0);
    const before = counter((await scrape()).text);
    await enqueue(ws, 6);
    await enqueue(other, 1);
    await expect(jobs.assertCapacity(ws, { producer: 'bulk' })).rejects.toBeInstanceOf(RetryLaterError);
    const res = await scrape();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toMatch(/^wb_queue_paused_workspaces\{queue="wb_jobs"\} 1$/m);
    expect(counter(res.text)).toBe(before + 1);
    expect(res.text).not.toContain(ws);
    expect(res.text).not.toContain(other);
  });

  test('consuming the rows resumes producers', async () => {
    await enqueue(ws, 6);
    await expect(jobs.assertCapacity(ws)).rejects.toBeInstanceOf(RetryLaterError);
    await adminSql(`update public.queue_outbox set state = 'consumed', consumed_at = now() where workspace_id = $1`, [ws]);
    await expect(jobs.assertCapacity(ws)).resolves.toBeUndefined();
    expect((await scrape()).text).not.toMatch(/^wb_queue_paused_workspaces\{queue="wb_jobs"\} [1-9]/m);
  });

  test('a non-uuid workspace id is validation_failed', async () => {
    await expect(jobs.assertCapacity('not-a-uuid')).rejects.toMatchObject({ code: 'validation_failed' });
  });
});
