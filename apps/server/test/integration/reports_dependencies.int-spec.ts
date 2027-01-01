import { ErrorEnvelopeSchema, ReportRowsResultSchema } from '@wb/types';
import { DdlExecutor } from '../../src/modules/tables/ddl/ddl-executor';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, toTableMeta } from '../support/factories';
import { as } from '../support/http';
import { runMaintenanceJobs } from '../support/jobs';
import { reportFixture, type ReportFixture } from '../support/report-fixture';

describe('[reports] dependency guards in Tables', () => {
  let t: TestApp;
  let fx: ReportFixture;
  const err = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body);
  const colId = (k: string) => fx.trips.columnsByKey.get(k)!.id;
  const objects = async (key: string) =>
    (await adminSql<{ relname: string }>(`select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = $1 and c.relname like $2 order by 1`, [fx.schema, `r\\_${key}%`])).map((r) => r.relname);
  /** A matview that really reads the table (pg_depend), like a built report's: the fixture's default view reads nothing. */
  const dependent = (f: ReportFixture) => {
    const c = (k: string) => f.trips.columnsByKey.get(k)!.physicalName;
    return `select "${c('hub')}"::text as hub, "${c('grade')}"::text as grade, count(*)::bigint as n from "${f.schema}"."${f.trips.physicalName}" group by 1, 2`;
  };
  const queuedRefresh = async (reportId: string) => {
    const [r] = await adminSql<{ id: string }>(
      `insert into public.report_refreshes (workspace_id, report_id, status, trigger) values ($1, $2, 'queued', 'manual') returning id`, [fx.ws, reportId]);
    return r!.id;
  };
  const status = async (id: string) => (await adminSql<{ status: string }>(`select status from public.reports where id = $1`, [id]))[0]!.status;

  beforeAll(async () => {
    t = await createTestApp();
  });
  beforeEach(async () => {
    fx = await reportFixture('alice', {});
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('[reports] deleting a column a live report uses is 409 in_use_by_report and names the report', async () => {
    const id = await fx.makeReport('fleet');
    const r = await as('alice').delete(`/v1/columns/${colId('hub')}`);
    expect(r.status).toBe(409);
    expect(err(r)).toMatchObject({ code: 'in_use_by_report', details: { reports: [{ id, key: 'fleet', name: 'fleet' }] } });
    // nothing changed: the column is not tombstoned
    const [c] = await adminSql<{ deleted_at: string | null }>(`select deleted_at from public.data_columns where id = $1`, [colId('hub')]);
    expect(c!.deleted_at).toBeNull();
  });

  test('[reports] a column no report reads can still be deleted', async () => {
    await fx.makeReport('fleet');
    expect((await as('alice').delete(`/v1/columns/${colId('km')}`)).status).toBe(204);
  });

  test('[reports] a type change on a column a live report uses is 409 in_use_by_report', async () => {
    const id = await fx.makeReport('fleet');
    const r = await as('alice').post(`/v1/columns/${colId('grade')}/change-type`).send({ type: 'number', dryRun: false });
    expect(r.status).toBe(409);
    expect(err(r)).toMatchObject({ code: 'in_use_by_report', details: { reports: [{ id, key: 'fleet' }] } });
  });

  test('[reports] a report with no live definition (draft only) does not block a delete or a type change', async () => {
    const id = await fx.makeReport('fleet', { status: 'draft', matview: false });
    await adminSql(`update public.reports set live_definition = null, live_hash = null where id = $1`, [id]);
    expect((await as('alice').post(`/v1/columns/${colId('grade')}/change-type`).send({ type: 'number', dryRun: false })).status).not.toBe(409);
    expect((await as('alice').delete(`/v1/columns/${colId('hub')}`)).status).toBe(204);
  });

  test('[reports] the list in details is capped at 10 reports', async () => {
    for (let i = 0; i < 12; i++) await fx.makeReport(`fleet_${i}`, { matview: false });
    const r = await as('alice').delete(`/v1/columns/${colId('hub')}`);
    expect(r.status).toBe(409);
    expect((err(r).details as { reports: unknown[] }).reports).toHaveLength(10);
  });

  test('[reports] archiving the source table leaves the report readable', async () => {
    const id = await fx.makeReport('fleet');
    expect((await as('alice').post(`/v1/tables/${fx.tripsId}/archive`)).status).toBe(200);
    const r = await as('alice').get(`/v1/reports/${id}/rows`);
    expect(r.status).toBe(200);
    expect(ReportRowsResultSchema.parse(r.body).total).toBe(16);
    expect(await status(id)).toBe('ready');
  });

  test('[reports] purging the source table breaks the report, audits it and leaves no r_ objects', async () => {
    const id = await fx.makeReport('fleet', { select: dependent(fx) });
    await adminSql(`update public.reports set next_refresh_at = now(), dirty_since = now() where id = $1`, [id]);
    const refreshId = await queuedRefresh(id);
    expect(await objects('fleet')).toEqual(['r_fleet', 'r_fleet__u', 'r_fleet__v']);
    expect((await as('alice').post(`/v1/tables/${fx.tripsId}/archive`)).status).toBe(200);
    const r = await as('alice').post(`/v1/tables/${fx.tripsId}/purge`);
    expect(r.status).toBe(204);
    await runMaintenanceJobs(t);
    expect(await status(id)).toBe('broken');
    expect(await objects('fleet')).toEqual([]);
    const [row] = await adminSql<{ next_refresh_at: string | null; dirty_since: string | null }>(`select next_refresh_at, dirty_since from public.reports where id = $1`, [id]);
    expect(row).toEqual({ next_refresh_at: null, dirty_since: null });
    const [f] = await adminSql<{ status: string }>(`select status from public.report_refreshes where id = $1`, [refreshId]);
    expect(f!.status).toBe('skipped');
    const audit = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'report.broken' and target_id = $2`, [fx.ws, id]);
    expect(Number(audit[0]!.n)).toBe(1);
  });

  test('[reports] purge finds a live report through the catalog even when its draft moved to another table', async () => {
    const id = await fx.makeReport('fleet', { select: dependent(fx) });
    const other = await makeTable(fx.ws, 'alice', 'vehicles', [colReq('text', { key: 'plate' })]);
    await adminSql(`update public.reports set source_table_ids = $2::uuid[] where id = $1`, [id, `{${other.id}}`]);
    expect((await as('alice').post(`/v1/tables/${fx.tripsId}/archive`)).status).toBe(200);
    expect((await as('alice').post(`/v1/tables/${fx.tripsId}/purge`)).status).toBe(204);
    expect(await status(id)).toBe('broken');
    expect(await objects('fleet')).toEqual([]);
  });

  test("[reports] purging a table leaves another workspace's reports and objects alone", async () => {
    const mine = await fx.makeReport('fleet', { select: dependent(fx) });
    const fx2 = await reportFixture('alice', {});
    const theirs = await fx2.makeReport('fleet', { select: dependent(fx2) });
    expect((await as('alice').post(`/v1/tables/${fx.tripsId}/archive`)).status).toBe(200);
    expect((await as('alice').post(`/v1/tables/${fx.tripsId}/purge`)).status).toBe(204);
    expect(await status(mine)).toBe('broken');
    expect(await status(theirs)).toBe('ready');
    const left = await adminSql<{ relname: string }>(`select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = $1 and c.relname like 'r\\_fleet%'`, [fx2.schema]);
    expect(left.map((x) => x.relname).sort()).toEqual(['r_fleet', 'r_fleet__u', 'r_fleet__v']);
    const audit = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where target_id = $1 and action = 'report.broken'`, [theirs]);
    expect(Number(audit[0]!.n)).toBe(0);
  });

  test('[reports] a build in flight (no live definition yet, __n exists) blocks a column delete and a type change', async () => {
    const id = await fx.makeReport('fleet', { status: 'building', matview: false });
    await adminSql(`update public.reports set live_definition = null, live_hash = null where id = $1`, [id]);
    await adminSql(`create materialized view "${fx.schema}"."r_fleet__n" as ${dependent(fx)} with no data`);
    const del = await as('alice').delete(`/v1/columns/${colId('hub')}`);
    expect(del.status).toBe(409);
    expect(err(del)).toMatchObject({ code: 'in_use_by_report', details: { reports: [{ id, key: 'fleet' }] } });
    const ty = await as('alice').post(`/v1/columns/${colId('grade')}/change-type`).send({ type: 'number', dryRun: false });
    expect(ty.status).toBe(409);
    expect(err(ty).code).toBe('in_use_by_report');
    // a column the in-flight build does not read is free
    expect((await as('alice').delete(`/v1/columns/${colId('km')}`)).status).toBe(204);
  });

  test('[reports] a type-change dry run reports the block', async () => {
    await fx.makeReport('fleet');
    const r = await as('alice').post(`/v1/columns/${colId('grade')}/change-type`).send({ type: 'number', dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: false, warnings: [expect.stringContaining('in_use_by_report: fleet')] });
  });

  test('[reports] a 2BP01 naming a report object maps to in_use_by_report; one naming anything else stays internal', async () => {
    const ddl = t.app.get(DdlExecutor);
    const real = ddl.run.bind(ddl);
    expect((await as('alice').post(`/v1/tables/${fx.tripsId}/archive`)).status).toBe(200);
    const force = (detail: string) =>
      jest.spyOn(ddl, 'run').mockImplementation(async (tx, stmts) => {
        if (stmts.some((x) => /^drop table/i.test(x))) throw Object.assign(new Error('cannot drop table'), { code: '2BP01', severity: 'ERROR', detail });
        return real(tx, stmts);
      });
    let spy = force('materialized view r_fleet depends on table t_trips');
    try {
      const r = await as('alice').post(`/v1/tables/${fx.tripsId}/purge`);
      expect(r.status).toBe(409);
      expect(err(r).code).toBe('in_use_by_report');
    } finally {
      spy.mockRestore();
    }
    spy = force('constraint fk_x on table y depends on table t_trips');
    try {
      expect((await as('alice').post(`/v1/tables/${fx.tripsId}/purge`)).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
  });
});
