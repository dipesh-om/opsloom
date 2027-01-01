import { OutboxBacklogDTOSchema, WorkspaceUsageDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, adminTx } from '../support/db';
import { dropCreatedWorkspaces, makeCatalogTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

jest.setTimeout(60_000);

// SP1-07: the outbox backlog per workspace and a workspace's 30 days of usage, with the plans of the queries behind them.

describe('[platform-admin] outbox backlog and usage history', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the backlog counts pending and dispatched per workspace and queue, with the oldest due age; future messages are not lag', async () => {
    const ws = await makeWorkspace('alice');
    const put = (state: string, ageSeconds: number, availableInSeconds = -ageSeconds, queue = 'wb_jobs') =>
      adminSql(
        `insert into public.queue_outbox (workspace_id, queue, message, state, available_at, dispatched_at)
         values ($1, $2, '{}'::jsonb, $3, now() + make_interval(secs => $4), case when $3 = 'dispatched' then now() - make_interval(secs => $5) end)`,
        [ws.id, queue, state, availableInSeconds, ageSeconds],
      );
    await put('pending', 120);
    await put('pending', 30);
    await put('pending', 0, 3600); // not due yet
    await put('dispatched', 300);
    await put('dispatched', 60);
    await put('dispatched', 10);
    await put('consumed', 900); // finished: not backlog
    await put('pending', 5, -5, 'wb_events');

    const res = await as('vera').get('/v1/platform/outbox?limit=200');
    expect(res.status).toBe(200);
    const mine = (res.body as unknown[]).map((x) => OutboxBacklogDTOSchema.parse(x)).filter((x) => x.workspaceId === ws.id);
    const jobs = mine.find((x) => x.queue === 'wb_jobs')!;
    expect(jobs).toMatchObject({ pending: 3, dispatched: 3 });
    expect(jobs.oldestPendingSeconds).toBeGreaterThanOrEqual(120);
    expect(jobs.oldestPendingSeconds).toBeLessThan(130);
    expect(jobs.oldestDispatchedSeconds).toBeGreaterThanOrEqual(300);
    expect(jobs.oldestDispatchedSeconds).toBeLessThan(310);
    expect(mine.find((x) => x.queue === 'wb_events')).toMatchObject({ pending: 1, dispatched: 0, oldestDispatchedSeconds: null });
    // a queue filter narrows it; the busiest comes first
    const events = await as('vera').get('/v1/platform/outbox?queue=wb_events&limit=200');
    expect((events.body as Array<{ queue: string }>).every((x) => x.queue === 'wb_events')).toBe(true);
    const counts = (res.body as Array<{ pending: number; dispatched: number }>).map((x) => x.pending + x.dispatched);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    expect(JSON.stringify(res.body)).not.toMatch(/"message"/);
  });

  test('a bad queue is refused, a non-staff user is refused', async () => {
    expect((await as('vera').get('/v1/platform/outbox?queue=nope')).status).toBe(422);
    expect((await as('vera').get('/v1/platform/outbox?queue=wb_dlq')).status).toBe(422);
    expect((await as('alice').get('/v1/platform/outbox')).status).toBe(403);
  });

  test('usage: 30 zero-filled days and 720 hours that match the tables, with the quotas', async () => {
    const ws = await makeWorkspace('alice');
    await adminSql(`insert into public.workspace_quotas (workspace_id, rows_per_day, max_syncs, runs_per_hour) values ($1, 5000, 7, 30) on conflict (workspace_id) do update set rows_per_day = 5000, max_syncs = 7, runs_per_hour = 30`, [ws.id]);
    await adminSql(`insert into public.inflow_usage (workspace_id, day, rows) values ($1, (now() at time zone 'utc')::date, 1234), ($1, (now() at time zone 'utc')::date - 3, 55)`, [ws.id]);
    await adminSql(`insert into public.inflow_usage (workspace_id, day, rows) values ($1, (now() at time zone 'utc')::date - 40, 99)`, [ws.id]); // outside the window
    const { tableId } = await makeCatalogTable(ws.id);
    const [conn] = await adminSql<{ id: string }>(`insert into public.inflow_connections (workspace_id, connector_key, name, config) values ($1, 'csv', 'u', '{}') returning id`, [ws.id]);
    const [sync] = await adminSql<{ id: string }>(
      `insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream, trigger, mode) values ($1, $2, $3, 'u', 'payload', 'manual', 'incremental') returning id`,
      [ws.id, tableId, conn.id],
    );
    const run = (ago: string, status = 'succeeded', started = true) =>
      adminSql(`insert into public.inflow_runs (workspace_id, sync_id, trigger, status, created_at, started_at) values ($1, $2, 'manual', $3, now() - $4::interval, case when $5 then now() end)`, [ws.id, sync.id, status, ago, started]);
    await run('10 minutes');
    await run('20 minutes');
    await run('5 hours');
    await run('800 hours'); // outside the window
    await run('10 minutes', 'failed', false); // never started: not counted, as in the workspace tile

    const res = await as('vera').get(`/v1/platform/workspaces/${ws.id}/usage`);
    expect(res.status).toBe(200);
    const u = WorkspaceUsageDTOSchema.parse(res.body);
    expect(u.quotas).toEqual({ rowsPerDay: 5000, maxSyncs: 7, runsPerHour: 30 });
    expect(u.syncs).toBe(1);
    expect(u.days).toHaveLength(30);
    expect(u.days.at(-1)!.rows).toBe(1234);
    expect(u.days.at(-4)!.rows).toBe(55);
    expect(u.days.reduce((n, d) => n + d.rows, 0)).toBe(1289);
    expect(u.hours).toHaveLength(720);
    const total = u.hours.reduce((n, h) => n + h.runs, 0);
    expect(total).toBe(3);
    expect(u.hours.at(-1)!.runs + u.hours.at(-2)!.runs).toBe(2); // the two recent runs fall in the last two hour buckets
    expect(new Date(u.hours[0].hour).getTime()).toBeLessThan(new Date(u.hours[1].hour).getTime());
  });

  test('usage: unknown or malformed id and non-staff', async () => {
    expect((await as('vera').get('/v1/platform/workspaces/00000000-0000-4000-8000-00000000dead/usage')).status).toBe(404);
    expect((await as('vera').get('/v1/platform/workspaces/not-a-uuid/usage')).status).toBe(422);
    expect((await as('alice').get('/v1/platform/workspaces/00000000-0000-4000-8000-00000000dead/usage')).status).toBe(403);
  });

  test('EXPLAIN: the queries read by index, never by scanning the whole table (usage by workspace and time, outbox by its live-state index)', async () => {
    const ws = await makeWorkspace('alice');
    // Enough runs spread over ~4 months that the 30-day filter is selective: the planner then has a real reason to prefer the (workspace_id, created_at) index
    const { tableId } = await makeCatalogTable(ws.id);
    const [conn] = await adminSql<{ id: string }>(`insert into public.inflow_connections (workspace_id, connector_key, name, config) values ($1, 'csv', 'u', '{}') returning id`, [ws.id]);
    const [sync] = await adminSql<{ id: string }>(
      `insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream, trigger, mode) values ($1, $2, $3, 'u', 'payload', 'manual', 'incremental') returning id`,
      [ws.id, tableId, conn.id],
    );
    await adminSql(`insert into public.inflow_runs (workspace_id, sync_id, trigger, status, created_at, started_at) select $1, $2, 'manual', 'succeeded', now() - make_interval(hours => g), now() from generate_series(1, 3000) g`, [ws.id, sync.id]);
    await adminSql('analyze public.inflow_runs');
    const plans = await adminTx(async (q) => {
      await q('set local enable_seqscan = off'); // a near-empty test table would otherwise always be a seq scan
      const explain = async (text: string, params: unknown[]): Promise<string> =>
        (await q<{ 'QUERY PLAN': string }>(`explain ${text}`, params)).map((r) => r['QUERY PLAN']).join('\n');
      return {
        usage: await explain(`select u.day, u.rows from public.inflow_usage u where u.workspace_id = $1 and u.day >= (now() at time zone 'utc')::date - 29`, [ws.id]),
        runs: await explain(`select date_trunc('hour', x.created_at, 'UTC'), count(*) from public.inflow_runs x where x.workspace_id = $1 and x.created_at >= now() - interval '719 hours' group by 1`, [ws.id]),
        outbox: await explain(`select o.workspace_id, o.queue, count(*) from public.queue_outbox o where o.state in ('pending', 'dispatched') group by 1, 2`, []),
      };
    });
    expect(plans.usage).toMatch(/Index.*inflow_usage_pkey/);
    expect(plans.runs).toMatch(/Index.*inflow_runs_ws_created_idx/);
    expect(plans.runs).toMatch(/created_at >=/);
    expect(plans.runs).not.toMatch(/Seq Scan on inflow_runs/);
    expect(plans.outbox).toMatch(/Index.*queue_outbox/);
    expect(plans.outbox).not.toMatch(/Seq Scan on queue_outbox/);
  });
});
