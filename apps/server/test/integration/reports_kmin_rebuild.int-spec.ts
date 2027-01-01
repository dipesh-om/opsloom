import { JOBS_PORT } from '../../src/common/jobs/jobs.port';
import { DbService } from '../../src/db/db.service';
import { ReportRefreshConsumer } from '../../src/modules/reports/refresh.consumer';
import { ReportRequeueConsumer } from '../../src/modules/reports/requeue.consumer';
import type { JobContext } from '../../src/modules/jobs/consumer.decorator';
import type { QueueMessage } from '@wb/types';
import { requeueIfStale, requeueOverriddenPage, resumeAfterDeadPage } from '../../src/modules/reports/report-rebuild';
import type { TenantContext } from '../../src/common/request-context';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

// k_min rebuild (CE-L4 slice 3b, docs/architecture/design/ce-l4-kmin.md §11.3): the blanking k is baked into the built view, so a change of
// an override or of the workspace floor queues a `build` refresh for the overridden reports (the old view serves until the swap).

describe('[reports] k_min: a change of an override or of the floor queues a rebuild', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let withOv: string;
  let plain: string;
  let draft: string;
  const build = () => ({ select: `select 'H1'::text as hub, 9::numeric as total, 9::bigint as __ns, false as __blank, 5::integer as __kb, 'total'::text as __km`, unique: 'hub' });
  const def = (col: (k: string) => string, tableId: string) => ({
    version: 1, source: { kind: 'table', tableId }, joins: [], filters: [],
    dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }],
    measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }],
  });
  const put = (id: string, overrides: unknown[]) =>
    as('alice').put(`/v1/reports/${id}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view'] }], overrides });
  const queued = (id: string) => adminSql<{ trigger: string; status: string; requested_by: string | null }>(`select trigger, status, requested_by from public.report_refreshes where report_id = $1 and status = 'queued'`, [id]);
  const finish = (id: string) => adminSql(`update public.report_refreshes set status = 'succeeded', finished_at = now() where report_id = $1 and status in ('queued', 'running')`, [id]);

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { carol: 'member' });
    await grantPermissionRole(fx.ws, 'carol', 'viewer', []);
    await setColumnLevel(fx.ws, fx.tripsId, 'km', 'member', 'hidden');
    withOv = await fx.makeReport('rb_with', { ...build(), definition: def });
    plain = await fx.makeReport('rb_plain', { ...build(), definition: def });
    draft = await fx.makeReport('rb_draft', { ...build(), definition: def, status: 'draft' });
    await adminSql(`update public.reports set live_definition = null where id = $1`, [draft]);
    await adminSql(`delete from public.report_refreshes where workspace_id = $1`, [fx.ws]);
    for (const id of [withOv, plain, draft]) await grantReport(fx.ws, id, 'viewer', ['view']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a new override queues one build for that report; an unchanged PUT queues nothing more', async () => {
    expect((await put(withOv, [{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }])).status).toBe(200);
    const q = await queued(withOv);
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ trigger: 'build', status: 'queued' });
    expect(q[0]!.requested_by).not.toBeNull();
    expect((await put(withOv, [{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }])).status).toBe(200);
    expect(await queued(withOv)).toHaveLength(1);
    expect(await queued(plain)).toHaveLength(0);
  });

  test('a changed k queues a new build once the previous one is done; while one is active nothing more is queued', async () => {
    expect((await put(withOv, [{ measureKey: 'total', roleKey: 'viewer', kMin: 6 }])).status).toBe(200);
    expect(await queued(withOv)).toHaveLength(1); // the active one is kept (it compiles at the k in force when it runs)
    await finish(withOv);
    expect((await put(withOv, [{ measureKey: 'total', roleKey: 'viewer', kMin: 7 }])).status).toBe(200);
    expect(await queued(withOv)).toHaveLength(1);
    const n = await adminSql<{ n: string }>(`select count(*) n from public.report_refreshes where report_id = $1`, [withOv]);
    expect(Number(n[0]!.n)).toBe(2);
  });

  const floorJobs = () => adminSql<{ id: string }>(`select id from public.jobs where workspace_id = $1 and kind = 'requeue_blanked_reports'`, [fx.ws]);
  const sysCtx = (): TenantContext => ({ workspaceId: fx.ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'kmin-floor' });
  const page = (p: { token: string; after: string | null; offset: number; by?: string | null }, size?: number) =>
    t.app.get(DbService).withTenant(sysCtx(), (tx) => requeueOverriddenPage(tx, t.app.get(JOBS_PORT), fx.ws, { by: null, ...p }, size));

  test('a floor change enqueues one paged job and queues no build itself; its page queues a build for every live report with an override, and for no other', async () => {
    await finish(withOv);
    const before = (await floorJobs()).length;
    const r = await as('alice').patch(`/v1/workspaces/${fx.ws}`).send({ settings: { reports: { kMinFloor: 9 } } });
    expect(r.status).toBe(200);
    expect((await floorJobs()).length).toBe(before + 1); // O(1) in the PATCH
    expect(await queued(withOv)).toHaveLength(0);
    expect(await page({ token: '00000000-0000-4000-8000-000000000001', after: null, offset: 0 })).toBe(1);
    expect(await queued(withOv)).toHaveLength(1);
    expect(await queued(plain)).toHaveLength(0);
    expect(await queued(draft)).toHaveLength(0);
    await finish(withOv);
    const same = await as('alice').patch(`/v1/workspaces/${fx.ws}`).send({ settings: { reports: { kMinFloor: 9 } } }); // unchanged floor
    expect(same.status).toBe(200);
    expect((await floorJobs()).length).toBe(before + 1);
  });

  test('a full page enqueues the next page once (idempotent key), keyed on the last report id', async () => {
    const token = '00000000-0000-4000-8000-000000000002';
    await finish(withOv);
    const before = (await floorJobs()).length;
    expect(await page({ token, after: null, offset: 0 }, 1)).toBe(1); // size 1 and one overridden report: full page
    expect((await floorJobs()).length).toBe(before + 1);
    await finish(withOv);
    await page({ token, after: null, offset: 0 }, 1); // a redelivery: same key, no second message
    expect((await floorJobs()).length).toBe(before + 1);
    expect(await page({ token, after: withOv, offset: 1 }, 1)).toBe(0); // past the last report: nothing, and no next page
    expect((await floorJobs()).length).toBe(before + 1);
  });

  test('a dead page hands the chain on: the next page is enqueued once under the page key, the gap is audited with counts, a short page ends the chain', async () => {
    const token = '00000000-0000-4000-8000-000000000009';
    const resume = (p: { after: string | null; offset: number }, size: number) =>
      t.app.get(DbService).withTenant(sysCtx(), (tx) => resumeAfterDeadPage(tx, t.app.get(JOBS_PORT), fx.ws, { token, by: null, ...p }, size));
    const before = (await floorJobs()).length;
    expect(await resume({ after: null, offset: 0 }, 1)).toEqual({ skipped: 1, resumed: true }); // a full page: the chain goes on after it
    expect((await floorJobs()).length).toBe(before + 1);
    const next = await adminSql<{ payload: { after: string; offset: number } }>(`select payload from public.jobs where workspace_id = $1 and idempotency_key = $2`, [fx.ws, `requeue_blanked_reports:${token}:${withOv}`]);
    expect(next[0]!.payload).toMatchObject({ after: withOv, offset: 1 });
    expect(await resume({ after: null, offset: 0 }, 1)).toEqual({ skipped: 1, resumed: true }); // a repeat finds the same key
    expect((await floorJobs()).length).toBe(before + 1);
    expect(await resume({ after: withOv, offset: 1 }, 1)).toEqual({ skipped: 0, resumed: false }); // past the last report: the chain ends
    expect((await floorJobs()).length).toBe(before + 1);

    // the consumer's onDead: audit with counts only; a malformed payload has no chain to hand on and writes nothing
    const dead = (payload: unknown) =>
      t.app.get(DbService).withTenant(sysCtx(), (tx) =>
        t.app.get(ReportRequeueConsumer).onDead({ workspaceId: fx.ws, kind: 'requeue_blanked_reports', payload } as unknown as QueueMessage, 'secret-looking boom', { tx, requestId: 'kmin-dead' } as unknown as JobContext));
    const audits = () => adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'report.k_min_rebuild_page_dead' order by created_at`, [fx.ws]);
    await dead({ token, after: null, offset: 0, by: null });
    await dead({ nonsense: true });
    const a = await audits();
    expect(a).toHaveLength(1);
    expect(a[0]!.data).toEqual({ run: token, offset: 0, reports: expect.any(Number), resumed: false });
    expect(JSON.stringify(a)).not.toContain('boom');
  });

  test('the pages cover many reports once each: nothing skipped, nothing twice, attributed to the actor', async () => {
    await adminSql(`delete from public.report_refreshes where workspace_id = $1`, [fx.ws]);
    await adminSql(`delete from public.report_measure_overrides where workspace_id = $1`, [fx.ws]);
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const id = await fx.makeReport(`rb_pg${n}`, { ...build(), definition: def });
      await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values ($1, $2, 'total', 'viewer', 5, (select owner_id from public.workspaces where id = $1))`, [fx.ws, id]);
      ids.push(id);
    }
    const actor = (await adminSql<{ owner_id: string }>(`select owner_id from public.workspaces where id = $1`, [fx.ws]))[0]!.owner_id;
    const token = '00000000-0000-4000-8000-000000000004';
    let p = { token, after: null as string | null, offset: 0, by: actor };
    for (let guard = 0; guard < 10; guard++) {
      const before = (await floorJobs()).length;
      await page(p, 2);
      const more = (await floorJobs()).length > before;
      const q = await adminSql<{ payload: { after: string; offset: number } }>(`select payload from public.jobs where workspace_id = $1 and kind = 'requeue_blanked_reports' and idempotency_key like $2 order by created_at desc limit 1`, [fx.ws, `%${token}:%`]);
      if (!more) break;
      p = { token, after: q[0]!.payload.after, offset: q[0]!.payload.offset, by: actor };
    }
    const rows = await adminSql<{ report_id: string; requested_by: string; delay: number }>(
      `select r.report_id, r.requested_by, round(extract(epoch from (r.created_at - min(r.created_at) over ()))) as delay from public.report_refreshes r where r.workspace_id = $1 and r.trigger = 'build' order by r.report_id`, [fx.ws]);
    expect(rows.map((r) => r.report_id)).toEqual([...ids].sort()); // each exactly once, in id order
    expect(new Set(rows.map((r) => r.requested_by))).toEqual(new Set([actor]));
  });

  test('a suspended workspace holds the page: it asks to be retried and queues nothing', async () => {
    await adminSql(`delete from public.report_refreshes where workspace_id = $1`, [fx.ws]);
    await adminSql(`update public.workspaces set status = 'suspended' where id = $1`, [fx.ws]);
    try {
      const msg = { workspaceId: fx.ws, kind: 'requeue_blanked_reports', payload: { token: '00000000-0000-4000-8000-000000000005', after: null, offset: 0, by: null } } as never;
      const r = await t.app.get(DbService).withTenant(sysCtx(), (tx) => t.app.get(ReportRequeueConsumer).finish(tx, { done: true }, msg, {} as never));
      expect(r).toEqual({ retryInSeconds: expect.any(Number) });
      expect(await adminSql(`select 1 from public.report_refreshes where workspace_id = $1`, [fx.ws])).toHaveLength(0);
    } finally {
      await adminSql(`update public.workspaces set status = 'active' where id = $1`, [fx.ws]);
    }
  });

  test('the finish and failure paths lock the report row before the refresh row: no deadlock against queueBuild', async () => {
    const id4 = await fx.makeReport('rb_fin', { ...build(), definition: def });
    await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values ($1, $2, 'total', 'viewer', 5, (select owner_id from public.workspaces where id = $1))`, [fx.ws, id4]);
    await adminSql(`delete from public.report_refreshes where report_id = $1`, [id4]);
    const [{ id: refreshId }] = await adminSql<{ id: string }>(`insert into public.report_refreshes (workspace_id, report_id, trigger, status) values ($1, $2, 'manual', 'running') returning id`, [fx.ws, id4]);
    const consumer = t.app.get(ReportRefreshConsumer);
    const msg = { workspaceId: fx.ws, kind: 'refresh_report', payload: { reportId: id4, refreshId } } as never;
    const a = await adminClient();
    try {
      await a.query('begin');
      await a.query(`select 1 from public.reports where id = $1 for update`, [id4]); // a queueBuild (or a PUT) holds the report row ...
      const fin = t.app.get(DbService).withTenant(sysCtx(), (tx) => consumer.finish(tx, { status: 'failed', code: 'boom', message: 'x' } as never, msg, {} as never));
      await new Promise((r) => setTimeout(r, 500)); // ... the finish waits for it before touching the refresh row
      await a.query(`select 1 from public.report_refreshes where id = $1 for update`, [refreshId]); // ... and takes the refresh row next
      await a.query('commit');
      await expect(fin).resolves.toEqual({ ok: true }); // refresh row first in the finish was a 40P01 here
    } finally {
      await a.query('rollback').catch(() => undefined);
      a.release();
    }
  });

  test('queueBuild takes the report row before the refresh row, as the build prepare and swap do: no deadlock against them', async () => {
    const id2 = await fx.makeReport('rb_lock', { ...build(), definition: def });
    await grantReport(fx.ws, id2, 'viewer', ['view']);
    await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values ($1, $2, 'total', 'viewer', 5, (select owner_id from public.workspaces where id = $1))`, [fx.ws, id2]);
    await adminSql(`delete from public.report_refreshes where report_id = $1`, [id2]);
    await adminSql(`insert into public.report_refreshes (workspace_id, report_id, trigger, status) values ($1, $2, 'schedule', 'queued')`, [fx.ws, id2]);
    const a = await adminClient();
    try {
      await a.query('begin');
      await a.query(`select 1 from public.reports where id = $1 for update`, [id2]); // a build prepare: the report row first
      const b = t.app.get(DbService).withTenant(sysCtx(), (tx) => requeueOverriddenPage(tx, t.app.get(JOBS_PORT), fx.ws, { token: '00000000-0000-4000-8000-000000000003', after: null, offset: 0, by: null }, 1000));
      await new Promise((r) => setTimeout(r, 500)); // B is now waiting for the report row
      await a.query(`select 1 from public.report_refreshes where report_id = $1 for update`, [id2]); // then the refresh row
      await a.query('commit');
      await expect(b).resolves.toBeGreaterThanOrEqual(0); // the old order (refresh row first) was a 40P01 here
    } finally {
      await a.query('rollback').catch(() => undefined);
      a.release();
    }
  });

  test('rebuildRequired on the report and in the list: true while the build is not what the overrides and floor say, false once it is', async () => {
    const id3 = await fx.makeReport('rb_flag', { ...build(), definition: def }); // built at k 5 over `total`
    const state = async () => {
      const one = (await as('alice').get(`/v1/reports/${id3}`)).body as { rebuildRequired?: boolean };
      const list = ((await as('alice').get(`/v1/workspaces/${fx.ws}/reports`)).body as { id: string; rebuildRequired?: boolean }[]).find((x) => x.id === id3);
      return [one.rebuildRequired, list?.rebuildRequired];
    };
    await adminSql(`update public.workspaces set settings = settings #- '{reports,kMinFloor}' where id = $1`, [fx.ws]);
    expect(await state()).toEqual([true, true]); // no override in force but the build still carries the blanking (the last override was removed)
    await adminSql(`update public.reports set built_blank = null where id = $1`, [id3]);
    expect(await state()).toEqual([false, false]); // no override and a build without blanking: nothing to rebuild
    await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values ($1, $2, 'total', 'viewer', 5, (select owner_id from public.workspaces where id = $1))`, [fx.ws, id3]);
    await adminSql(`update public.reports set built_blank = null where id = $1`, [id3]);
    expect(await state()).toEqual([true, true]); // an override added since the build
    await adminSql(`update public.reports set built_blank = '{"k":5,"keys":["total"]}'::jsonb where id = $1`, [id3]);
    expect(await state()).toEqual([false, false]);
    await adminSql(`update public.report_measure_overrides set k_min = 8 where report_id = $1`, [id3]);
    expect(await state()).toEqual([true, true]); // k raised since the build
  });

  describe('with a refresh in the way, and the finish step', () => {
    let id: string;
    const sys = (): TenantContext => ({ workspaceId: fx.ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'kmin-requeue' });
    const requeue = (after = false) => t.app.get(DbService).withTenant(sys(), (tx) => requeueIfStale(tx, t.app.get(JOBS_PORT), fx.ws, id, after));
    const states = () => adminSql<{ trigger: string; status: string }>(`select trigger, status from public.report_refreshes where report_id = $1 order by created_at, id`, [id]);
    const active = (trigger: string, status: string) => adminSql(`insert into public.report_refreshes (workspace_id, report_id, trigger, status) values ($1, $2, $3, $4)`, [fx.ws, id, trigger, status]);
    const clear = () => adminSql(`delete from public.report_refreshes where report_id = $1`, [id]);
    const setK = (k: number) => put(id, [{ measureKey: 'total', roleKey: 'viewer', kMin: k }]);
    beforeAll(async () => {
      await adminSql(`update public.workspaces set settings = settings #- '{reports,kMinFloor}' where id = $1`, [fx.ws]); // the earlier test raised the floor
      id = await fx.makeReport('rb_way', { ...build(), definition: def });
      await grantReport(fx.ws, id, 'viewer', ['view']);
      await adminSql(`delete from public.report_measure_overrides where report_id <> $1 and workspace_id = $2`, [id, fx.ws]);
      expect((await setK(5)).status).toBe(200);
      await clear();
    });

    test('a queued refresh_report is cancelled and the build takes its slot; the job row carries the refresh id', async () => {
      await active('change', 'queued');
      expect((await setK(7)).status).toBe(200);
      expect((await states()).map((x) => `${x.trigger}:${x.status}`)).toEqual(['change:skipped', 'build:queued']);
      const [b] = await adminSql<{ id: string }>(`select id from public.report_refreshes where report_id = $1 and trigger = 'build'`, [id]);
      const jobs = await adminSql<{ kind: string; payload: { reportId: string; refreshId: string } }>(`select kind, payload from public.jobs where idempotency_key = $1`, [`build_report:${b!.id}`]);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ kind: 'build_report', payload: { reportId: id, refreshId: b!.id } });
      await clear();
    });

    test('a running refresh_report is left alone, and its finish step queues the build the stale view needs; a current view queues nothing', async () => {
      await active('manual', 'running');
      expect((await setK(8)).status).toBe(200);
      expect((await states()).map((x) => x.status)).toEqual(['running']); // the one active slot is taken
      await adminSql(`update public.report_refreshes set status = 'succeeded', finished_at = now() where report_id = $1`, [id]);
      expect(await requeue()).toBe(true); // the view still says k = 5 / {total}; the override says 8
      expect((await states()).map((x) => `${x.trigger}:${x.status}`)).toEqual(['manual:succeeded', 'build:queued']);
      await clear();
      expect((await setK(5)).status).toBe(200); // back to what the view was built at
      await clear();
      expect(await requeue()).toBe(false);
      expect(await states()).toHaveLength(0);
    });

    test('a failed build retries up to three times (its own failures count, not failures_in_row); the loop guard counts only finish-queued builds', async () => {
      expect((await setK(9)).status).toBe(200);
      await clear();
      const failed = (n: number, by: string | null = null) =>
        adminSql(`insert into public.report_refreshes (workspace_id, report_id, trigger, status, requested_by) select $1, $2, 'build', 'failed', $3::uuid from generate_series(1, $4)`, [fx.ws, id, by, n]);
      await adminSql(`update public.reports set failures_in_row = 3 where id = $1`, [id]); // refresh failures do not use up the build's retries
      await failed(1);
      expect(await requeue(true)).toBe(true);
      await clear();
      await failed(4);
      expect(await requeue(true)).toBe(false); // the fourth failed build in two hours: stop
      await clear();
      await adminSql(`update public.reports set failures_in_row = 0 where id = $1`, [id]);
      const [u] = await adminSql<{ id: string }>(`select user_id as id from public.workspace_members where workspace_id = $1 limit 1`, [fx.ws]);
      await failed(3, u!.id);
      expect(await requeue()).toBe(true); // three builds a user asked for do not trip the guard
      await clear();
      await failed(3);
      expect(await requeue()).toBe(false); // three finish-queued builds in ten minutes do
      await clear();
    });

    test('cancelling a queued scheduled refresh keeps the schedule: next_refresh_at is set again', async () => {
      await adminSql(`update public.reports set schedule_cron = '0 * * * *', next_refresh_at = null where id = $1`, [id]);
      await active('schedule', 'queued');
      expect((await setK(6)).status).toBe(200);
      expect((await states()).map((x) => `${x.trigger}:${x.status}`)).toEqual(['schedule:skipped', 'build:queued']);
      const [r] = await adminSql<{ next: Date | null }>(`select next_refresh_at as next from public.reports where id = $1`, [id]);
      expect(r!.next).not.toBeNull();
      await clear();
    });

    test('a denied change queues nothing: a non-manager PUT and a non-admin floor change', async () => {
      const before = await states();
      const denied = await as('carol').put(`/v1/reports/${id}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view'] }], overrides: [{ measureKey: 'total', roleKey: 'viewer', kMin: 6 }] });
      expect(denied.status).toBeGreaterThanOrEqual(400);
      const floor = await as('carol').patch(`/v1/workspaces/${fx.ws}`).send({ settings: { reports: { kMinFloor: 20 } } });
      expect(floor.status).toBeGreaterThanOrEqual(400);
      expect(await states()).toEqual(before);
    });
  });
});
