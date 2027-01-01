import { randomUUID } from 'node:crypto';
import { PlatformMetricsDTOSchema, SystemHealthDTOSchema } from '@wb/types';
import { PLATFORM_QUEUES, type PlatformQueues } from '../../src/modules/platform/platform-queues';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropAccessGrants, dropCreatedWorkspaces, makeAccessGrant, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { PLATFORM_GATE_CASES } from '../support/platform-gate-cases';

const CASES = PLATFORM_GATE_CASES.filter((c) => c.template.startsWith('/v1/platform/system/'));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A series' value from the public exposition (no label, or the given job). */
const seriesValue = (text: string, name: string, job?: string): number | null => {
  const re = job === undefined ? new RegExp(`^${name} ([0-9.e+-]+)$`, 'm') : new RegExp(`^${name}\\{job="${job}"\\} ([0-9.e+-]+)$`, 'm');
  const m = re.exec(text);
  return m ? Number(m[1]) : null;
};
const waitFor = async (fn: () => Promise<boolean>, ms = 9_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (await fn()) return true;
  return false;
};

describe('[platform-admin] system', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterEach(async () => {
    await dropAccessGrants();
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await adminSql(`delete from public.jobs where kind = 'sys-iso'`);
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('health lists db, queues, workers, cron (wb_* jobs) and signals', async () => {
    // scheduler_runs is written by SystemSchedulers; make sure the expected rows exist whether or not it ticked in this stack
    for (const job of ['wb_due_syncs', 'wb_due_timers', 'wb_maintenance', 'wb_queue_repair', 'wb_platform_tick'])
      await adminSql(`insert into public.scheduler_runs (job, last_status) values ($1, 'ok') on conflict (job) do nothing`, [job]);
    const r = await as('vera').get('/v1/platform/system/health');
    expect(r.status).toBe(200);
    const h = SystemHealthDTOSchema.parse(r.body);
    expect(Object.keys(h).sort()).toEqual(Object.keys(r.body).sort());
    expect(h.cron.map((c) => c.job)).toEqual(expect.arrayContaining(['wb_due_syncs', 'wb_due_timers', 'wb_maintenance', 'wb_queue_repair', 'wb_platform_tick']));
    expect(h.cron.every((c) => c.job.startsWith('wb_'))).toBe(true);
    expect(h.db.primary).toBe('ok');
    expect(h.queues.map((q) => q.queue).sort()).toEqual(['inflow_jobs', 'wb_events', 'wb_jobs', 'wb_maintenance', 'wb_platform']);
    expect(['ok', 'degraded']).toContain(h.status);
  });

  test('metrics snapshot parses and carries rates and the queue stats', async () => {
    await as('vera').get('/v1/platform/system/health');
    const r = await as('vera').get('/v1/platform/system/metrics');
    expect(r.status).toBe(200);
    const m = PlatformMetricsDTOSchema.parse(r.body);
    expect(m.http.requestsPerMinute).toBeGreaterThan(0);
    expect(m.queues).toHaveLength(5);
  });

  test('a failed part is reported inside the DTO (never a 5xx)', async () => {
    const queues = t.app.get<PlatformQueues>(PLATFORM_QUEUES);
    jest.spyOn(queues, 'stats').mockRejectedValue(new Error('queue backend down'));
    jest.spyOn(queues, 'schedulerStatus').mockRejectedValue(new Error('cron down'));
    const r = await as('vera').get('/v1/platform/system/health');
    expect(r.status).toBe(200);
    const h = SystemHealthDTOSchema.parse(r.body);
    expect(h).toMatchObject({ status: 'degraded', queues: [], cron: [] });
    expect(h.db.primary).toBe('ok');
    expect(JSON.stringify(r.body)).not.toMatch(/backend down|cron down/);
  });

  test('a failed cron run shows as cron_failed (status only, never the run message) and feeds wb_cron_failures_total', async () => {
    const before = seriesValue((await http().get('/metrics')).text, 'wb_cron_failures_total', 'wb_maintenance');
    const [prev] = await adminSql<{ last_run_at: string; last_status: string; last_error: string | null }>(`select last_run_at, last_status, last_error from public.scheduler_runs where job = 'wb_maintenance'`);
    await adminSql(
      `insert into public.scheduler_runs (job, last_run_at, last_status, last_error) values ('wb_maintenance', now(), 'error', 'platform_system test')
       on conflict (job) do update set last_run_at = excluded.last_run_at, last_status = 'error', last_error = 'platform_system test'`,
    );
    try {
      const r = await as('vera').get('/v1/platform/system/health');
      const h = SystemHealthDTOSchema.parse(r.body);
      expect(h.cron.find((c) => c.job === 'wb_maintenance')?.lastStatus).toBe('failed');
      expect(h.signals).toContainEqual(expect.objectContaining({ key: 'cron_failed', severity: 'warning', link: '/system' }));
      expect(JSON.stringify(r.body)).not.toContain('platform_system test');
      expect(await waitFor(async () => (seriesValue((await http().get('/metrics')).text, 'wb_cron_failures_total', 'wb_maintenance') ?? 0) >= (before ?? 0) + 1)).toBe(true);
    } finally {
      // scheduler_runs keeps only the last run: put the previous one back (or mark ok when there was none)
      await adminSql(
        `insert into public.scheduler_runs (job, last_run_at, last_status, last_error) values ('wb_maintenance', coalesce($1::timestamptz, now()), $2, $3)
         on conflict (job) do update set last_run_at = excluded.last_run_at, last_status = excluded.last_status, last_error = excluded.last_error`,
        [prev?.last_run_at ?? null, prev?.last_status ?? 'ok', prev?.last_error ?? null],
      );
    }
    expect(SystemHealthDTOSchema.parse((await as('vera').get('/v1/platform/system/health')).body).signals.some((s) => s.key === 'cron_failed')).toBe(false);
  });

  test('a live break-glass grant raises the signal and wb_break_glass_active; /metrics stays public with no workspace label', async () => {
    const ws = await makeWorkspace('alice');
    await makeAccessGrant('quinn', ws.id);
    const h = SystemHealthDTOSchema.parse((await as('vera').get('/v1/platform/system/health')).body);
    expect(h.signals).toContainEqual(expect.objectContaining({ key: 'break_glass_active', severity: 'info', count: 1 }));
    expect(await waitFor(async () => (seriesValue((await http().get('/metrics')).text, 'wb_break_glass_active') ?? 0) >= 1)).toBe(true);
    const pub = await http().get('/metrics');
    expect(pub.status).toBe(200);
    expect(pub.text).not.toMatch(/workspace=|workspaceId|workspace_id/);
    expect(pub.text).not.toContain(ws.id);
    await dropAccessGrants();
    expect(await waitFor(async () => seriesValue((await http().get('/metrics')).text, 'wb_break_glass_active') === 0)).toBe(true);
  });

  test('cross-tenant isolation: the system payloads hold aggregates only, no workspace-private data', async () => {
    const [a, b] = [await makeWorkspace('alice'), await makeWorkspace('zed')];
    const secret = `SYS-SECRET-${randomUUID()}`;
    const rows = await adminSql<{ name: string; slug: string }>(`select name, slug from public.workspaces where id = any($1::uuid[])`, [[a.id, b.id]]);
    for (const ws of [a.id, b.id])
      await adminSql(
        `insert into public.jobs (workspace_id, kind, queue, idempotency_key, payload, status, phase, dead_reason, attempts, last_error)
         values ($1, 'sys-iso', 'wb_jobs', $2, $3::jsonb, 'dead', 'failed', 'max_attempts', 10, $4)`,
        [ws, `sys-${randomUUID()}`, JSON.stringify({ secret }), secret],
      );
    await adminSql(`insert into public.dead_letters (workspace_id, queue, source_queue, message, error) values ($1, 'wb_dlq', 'wb_jobs', $2::jsonb, $3)`, [
      a.id,
      JSON.stringify({ queue: 'wb_jobs', message: { workspaceId: a.id, kind: 'invoke', payload: { secret } }, error: secret, attempts: 1 }),
      secret,
    ]);
    try {
      const body = JSON.stringify([(await as('vera').get('/v1/platform/system/health')).body, (await as('vera').get('/v1/platform/system/metrics')).body]);
      for (const needle of [secret, a.id, b.id, 'sys-iso', ...rows.flatMap((r) => [r.name, r.slug])]) expect(body).not.toContain(needle);
      // the dead jobs of both workspaces are counted, as a number
      const h = SystemHealthDTOSchema.parse(JSON.parse(body)[0]);
      expect(h.signals.find((s) => s.key === 'dead_jobs')?.count).toBeGreaterThanOrEqual(2);
    } finally {
      await adminSql(`delete from public.dead_letters where workspace_id = $1`, [a.id]);
    }
  });

  describe('gate', () => {
    test('every route has a gate row', () => expect(CASES.map((c) => c.template).sort()).toEqual(['/v1/platform/system/health', '/v1/platform/system/metrics']));

    test.each(CASES.map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))('%s: workspace members are not platform members; unauthenticated is 401; every platform role reads', async (_n, c) => {
      for (const u of ['alice', 'bob', 'carol'] as const) {
        const r = await as(u)[c.method](c.path());
        expect([r.status, r.body.code]).toEqual([403, 'not_platform_member']);
      }
      expect([(await http()[c.method](c.path())).status]).toEqual([401]);
      for (const u of ['vera', 'quinn', 'pat'] as const) expect((await as(u)[c.method](c.path())).status).toBe(200);
    });
  });
});
