import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { reportFixture, type ReportFixture } from '../support/report-fixture';

// k_min slice 3d (design note docs/architecture/design/ce-l4-kmin.md B2): while a report has overrides, its definition may be changed only by the
// workspace owner or admin or by someone who can read every column it uses, and each such change is audited.

describe('[reports] k_min: definition edits on an overridden report', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let id: string;
  const key = (fn: string) => ({
    version: 1, source: { kind: 'table', table: 'trips' }, joins: [], filters: [],
    dimensions: [{ key: 'hub', label: 'Hub', ref: 'hub' }],
    measures: [{ key: 'total', label: 'Total', fn, ref: 'km' }],
  });
  const put = async (user: 'alice' | 'bob' | 'carol', fn: string, report = id) => (await adminSql(`update public.reports set lock_version = 0 where id = $1`, [report]), as(user)).put(`/v1/reports/${report}/definition`).send({ definition: key(fn), lockVersion: 0 });
  const label = (user: 'alice' | 'bob' | 'carol', name: string) =>
    adminSql(`update public.reports set lock_version = 0 where id = $1`, [id]).then(() => as(user).put(`/v1/reports/${id}/definition`).send({ definition: { ...key('max'), measures: [{ key: 'total', label: name, fn: 'max', ref: 'km' }] }, lockVersion: 0 }));
  const access = (user: 'alice' | 'bob' | 'carol', overrides: unknown[], report = id) =>
    as(user).put(`/v1/reports/${report}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view'] }], overrides });
  const count = { ...key('max'), measures: [{ key: 'total', label: 'Total', fn: 'count' }] }; // resolvable by an editor who cannot read km
  const audits = () => adminSql<{ data: { by: string } }>(`select data from public.audit_log where workspace_id = $1 and action = 'report.definition_changed_overridden' and target_id = $2 order by created_at`, [fx.ws, id]);
  const override = (report: string) =>
    adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values ($1, $2, 'total', 'viewer', 5, (select owner_id from public.workspaces where id = $1))`, [fx.ws, report]);

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { bob: 'member', carol: 'member' });
    await grantPermissionRole(fx.ws, 'bob', 'mgr_reader', ['manage_reports', 'manage_access']);
    await grantPermissionRole(fx.ws, 'carol', 'mgr_blind', ['manage_reports', 'manage_access']);
    await grantPermissionRole(fx.ws, 'alice', 'viewer', []);
    await grantPermissionRole(fx.ws, 'alice', 'viewer2', []); // a second role: one overridden report per (column, role)
    await grantPermissionRole(fx.ws, 'alice', 'viewer3', []);
    await setColumnLevel(fx.ws, fx.tripsId, 'km', 'member', 'hidden'); // levels merge by the highest one: the reader role lifts it, the blind one does not
    await setColumnLevel(fx.ws, fx.tripsId, 'km', 'mgr_reader', 'read');
    await setGrant(fx.ws, fx.tripsId, 'mgr_reader', ['view']);
    await setGrant(fx.ws, fx.tripsId, 'mgr_blind', ['view']);
    await setColumnLevel(fx.ws, fx.tripsId, 'km', 'mgr_blind', 'hidden');
    const def = (col: (k: string) => string, tableId: string) => ({
      version: 1, source: { kind: 'table', tableId }, joins: [], filters: [],
      dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }],
      measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }],
    });
    id = await fx.makeReport('guard_rep', { select: `select 'H1'::text as hub, 9::numeric as total`, unique: 'hub', definition: def });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('without overrides anyone with manage_reports who can resolve the definition edits it, and nothing extra is audited', async () => {
    const first = await put('bob', 'avg'); expect(first.status).toBe(200);
    expect(await audits()).toHaveLength(0);
    await adminSql(`update public.reports set lock_version = 0 where id = $1`, [id]);
  });

  test('with an override, an editor who cannot read a hidden column the report uses gets 403 and nothing changes', async () => {
    await override(id);
    const before = (await adminSql<{ h: string }>(`select definition::text h from public.reports where id = $1`, [id]))[0]!.h;
    const r = await put('carol', 'min');
    expect(r.status).toBe(403);
    expect((r.body as { details?: { reason?: string } }).details?.reason).toBe('definition_changed_overridden');
    expect((await adminSql<{ h: string }>(`select definition::text h from public.reports where id = $1`, [id]))[0]!.h).toBe(before);
    expect(await audits()).toHaveLength(0);
  });

  test('a reader of every column, and the owner, may change it; each change is audited with who allowed it', async () => {
    expect((await put('bob', 'min')).status).toBe(200);
    expect((await audits()).map((a) => a.data.by)).toEqual(['reader']);
    await adminSql(`update public.reports set lock_version = 0 where id = $1`, [id]);
    expect((await put('alice', 'max')).status).toBe(200);
    expect((await audits()).map((a) => a.data.by)).toEqual(['reader', 'admin']);
  });

  test('a save that changes nothing the SQL depends on (same definition) is not a definition change and is not audited', async () => {
    expect((await put('bob', 'max')).status).toBe(200); // same as stored
    expect(await audits()).toHaveLength(2);
  });

  test('a blind manager cannot get round it with a definition she CAN resolve (count, no km) that differs from the stored one', async () => {
    await adminSql(`update public.reports set lock_version = 0 where id = $1`, [id]);
    const r = await as('carol').put(`/v1/reports/${id}/definition`).send({ definition: count, lockVersion: 0 });
    expect(r.status).toBe(403);
    expect((r.body as { details?: { reason?: string } }).details?.reason).toBe('definition_changed_overridden');
    expect(await audits()).toHaveLength(2);
  });

  test('a no-op save by a refused editor is refused too (she cannot resolve what is stored); a label-only change by a reader is allowed and not audited', async () => {
    await adminSql(`update public.reports set lock_version = 0 where id = $1`, [id]);
    expect((await as('carol').put(`/v1/reports/${id}/definition`).send({ definition: key('max'), lockVersion: 0 })).status).toBe(403);
    expect((await label('bob', 'Total km')).status).toBe(200);
    expect(await audits()).toHaveLength(2);
    // and the new label is the one stored (the change was applied, not just accepted)
    expect((await adminSql<{ l: string }>(`select definition #>> '{measures,0,label}' as l from public.reports where id = $1`, [id]))[0]!.l).toBe('Total km');
  });

  test('strip and re-add: removing the last override or adding one needs the same standing as editing the definition', async () => {
    const before = await adminSql(`select 1 from public.report_measure_overrides where report_id = $1`, [id]);
    expect(before).toHaveLength(1);
    const strip = await access('carol', []);
    expect(strip.status).toBe(403);
    expect((await adminSql(`select 1 from public.report_measure_overrides where report_id = $1`, [id]))).toHaveLength(1); // nothing removed
    // a report with no override: the blind manager may not add one, the reader may
    const other = await fx.makeReport('guard_other', { select: `select 'H1'::text as hub, 9::numeric as total`, unique: 'hub', definition: (col, tableId) => ({
      version: 1, source: { kind: 'table', tableId }, joins: [], filters: [],
      dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }], measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }] }) });
    expect((await access('carol', [{ measureKey: 'total', roleKey: 'viewer2', kMin: 5 }], other)).status).toBe(403);
    expect(await adminSql(`select 1 from public.report_measure_overrides where report_id = $1`, [other])).toHaveLength(0);
    expect((await access('bob', [{ measureKey: 'total', roleKey: 'viewer2', kMin: 5 }], other)).status).toBe(200);
    expect((await access('bob', [], other)).status).toBe(200); // the reader may also remove it
    expect(await adminSql(`select 1 from public.report_measure_overrides where report_id = $1`, [other])).toHaveLength(0);
  });

  test('race: the access PUT locks the report row before it reads it, so it sees a definition PUT that was in flight', async () => {
    const race = await fx.makeReport('guard_race', { select: `select 'H1'::text as hub, 9::numeric as total`, unique: 'hub', definition: (col, tableId) => ({
      version: 1, source: { kind: 'table', tableId }, joins: [], filters: [],
      dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }], measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }] }) });
    const holder = await adminClient();
    try {
      await holder.query('begin');
      // a definition PUT mid-flight: it holds the row and has renamed the measure; the access PUT must read the row only after it commits
      await holder.query(`update public.reports set definition = replace(definition::text, '"key": "total"', '"key": "total2"')::jsonb, live_definition = replace(live_definition::text, '"key": "total"', '"key": "total2"')::jsonb where id = $1`, [race]);
      const p = access('alice', [{ measureKey: 'total2', roleKey: 'viewer3', kMin: 5 }], race).then((r) => r); // .then sends it now
      await new Promise((r) => setTimeout(r, 700));
      await holder.query('commit');
      expect((await p).status).toBe(200); // read before the commit it would be 422 unknown_measure
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release();
    }
  });

  test('race as a refused manager: the guard sees a definition PUT in flight that makes the report read the hidden column', async () => {
    let km = '';
    const racer = await fx.makeReport('guard_race2', { select: `select 'H1'::text as hub, 9::numeric as total`, unique: 'hub', definition: (col, tableId) => {
      km = col('km');
      return { version: 1, source: { kind: 'table', tableId }, joins: [], filters: [],
        dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }], measures: [{ key: 'total', label: 'Total', fn: 'count' }] }; // she can resolve this one
    } });
    const sums = JSON.stringify([{ key: 'total', label: 'Total', fn: 'sum', ref: km }]);
    const holder = await adminClient();
    try {
      await holder.query('begin');
      await holder.query(`update public.reports set definition = jsonb_set(definition, '{measures}', $2::jsonb), live_definition = jsonb_set(live_definition, '{measures}', $2::jsonb) where id = $1`, [racer, sums]);
      const p = access('carol', [{ measureKey: 'total', roleKey: 'viewer2', kMin: 5 }], racer).then((r) => r); // .then sends it now
      await new Promise((r) => setTimeout(r, 700));
      await holder.query('commit');
      const res = await p;
      expect(res.status).toBe(403); // read before the commit the report would only count: allowed
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release();
    }
    expect(await adminSql(`select 1 from public.report_measure_overrides where report_id = $1`, [racer])).toHaveLength(0);
  });
});
