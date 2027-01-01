import { ErrorEnvelopeSchema, ReportAccessDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { defineAttr, dropCreatedWorkspaces, grantPermissionRole, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

// SP-CB-11: a reader with a row scope reads a report limited to the rows the scope allows, through scope dimensions
// (design note docs/architecture/design/sp-cb-11-row-scoped-reports.md). The fixture's view holds hubs H1..H5 x grades A,B,C (n = 1..3)
// plus one null-hub row. carol holds the base role `member` (the table grant under test) and the custom role `viewer`.
describe('[security] row-scoped report readers', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let scoped: string;
  let unmarked: string;
  const code = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body).code;
  const hubIs = (h: string) => ({ '==': [{ var: 'row.hub' }, h] });
  const scopeMember = (view: unknown) => setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: view as never });
  const open = () => setGrant(fx.ws, fx.tripsId, 'member', ['view', 'create', 'edit', 'delete']);
  const read = (id: string, q = '') => as('carol').get(`/v1/reports/${id}/rows${q}`);
  const body = (r: { body: unknown }) => r.body as { rows: Record<string, unknown>[]; nextCursor: string | null; total: number };
  const hubs = (r: { body: unknown }) => [...new Set(body(r).rows.map((x) => x.hub))].sort();
  const csv = () =>
    as('carol')
      .get(`/v1/reports/${scoped}/export`)
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, String(res.headers['content-type']).includes('json') ? JSON.parse(data) : data));
      });
  const withDims = (scopeHub: boolean, scopeGrade = false) => (col: (k: string) => string, tableId: string) => ({
    version: 1,
    source: { kind: 'table', tableId },
    joins: [],
    filters: [],
    dimensions: [
      { key: 'hub', label: 'Hub', ref: col('hub'), ...(scopeHub ? { scope: true } : {}) },
      { key: 'grade', label: 'Grade', ref: col('grade'), ...(scopeGrade ? { scope: true } : {}) },
    ],
    measures: [{ key: 'n', label: 'N', fn: 'count' }],
  });

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { bob: 'member', carol: 'member', dave: 'admin' });
    await grantPermissionRole(fx.ws, 'carol', 'viewer', []);
    await grantPermissionRole(fx.ws, 'bob', 'reports_mgr', ['manage_reports', 'manage_access']);
    scoped = await fx.makeReport('scoped_rep', { definition: withDims(true) });
    unmarked = await fx.makeReport('unmarked_rep', { definition: withDims(false) });
    for (const id of [scoped, unmarked]) await grantReport(fx.ws, id, 'viewer', ['view', 'export']);
    await adminSql(`update public.workspace_roles set permissions = array['export_data'] where workspace_id = $1 and key = 'viewer'`, [fx.ws]);
  });
  afterEach(open);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('R1 an unrestricted reader and the owner read every group', async () => {
    expect(hubs(await read(scoped))).toEqual(['H1', 'H2', 'H3', 'H4', 'H5', null]);
    expect(body(await as('alice').get(`/v1/reports/${scoped}/rows`)).rows).toHaveLength(16);
    await scopeMember(hubIs('H1'));
    expect(body(await as('dave').get(`/v1/reports/${scoped}/rows`)).rows).toHaveLength(16); // an admin is never scoped
  });

  test('R10 the view merges NULL and the empty string, so a scope that treats them differently shows neither group', async () => {
    for (const scope of [{ '==': [{ var: 'row.hub' }, null] }, { '!=': [{ var: 'row.hub' }, ''] }, { '!': [{ var: 'row.hub' }] }]) {
      await scopeMember(scope);
      const r = await read(scoped);
      expect(r.status === 200 && body(r).rows.some((x) => x.hub === null)).toBe(false);
    }
  });

  test('R2 a scope on a scope dimension limits the rows; the null-hub group is not shown (R10)', async () => {
    await scopeMember(hubIs('H1'));
    const r = await read(scoped);
    expect(r.status).toBe(200);
    expect(hubs(r)).toEqual(['H1']);
    expect(body(r).rows).toHaveLength(3);
    expect(body(r).total).toBe(3);
  });

  test('R2 an actor attribute in the scope is bound at read time', async () => {
    await defineAttr(fx.ws, 'home_hub', 'text');
    await adminSql(`update public.workspace_members set attributes = '{"home_hub":"H4"}'::jsonb where workspace_id = $1 and user_id = $2`, [fx.ws, SEED.users.carol]);
    await scopeMember({ '==': [{ var: 'row.hub' }, { var: 'actor.attributes.home_hub' }] });
    expect(hubs(await read(scoped))).toEqual(['H4']);
    await adminSql(`update public.workspace_members set attributes = '{"home_hub":"H2"}'::jsonb where workspace_id = $1 and user_id = $2`, [fx.ws, SEED.users.carol]);
    expect(hubs(await read(scoped))).toEqual(['H2']);
    await adminSql(`update public.workspace_members set attributes = '{}'::jsonb where workspace_id = $1 and user_id = $2`, [fx.ws, SEED.users.carol]);
    expect(body(await read(scoped)).rows).toEqual([]); // no attribute: the scope matches nothing, never everything
  });

  test('R3 a variable with no scope dimension refuses the whole read, naming it', async () => {
    for (const [scope, missing] of [
      [{ '==': [{ var: 'row.grade' }, 'A'] }, ['trips.grade']], // a dimension, but not a scope dimension
      [{ '==': [{ var: 'row.km' }, 1] }, ['trips.km']], // not in the report at all
      [{ '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] }, ['trips.created_by']],
      [{ and: [hubIs('H1'), { '==': [{ var: 'row.km' }, 1] }] }, ['trips.km']], // one covered, one not
      [{ '==': [{ var: 'row.id' }, 'x'] }, ['trips.id']],
    ] as const) {
      await scopeMember(scope);
      const r = await read(scoped);
      expect([r.status, code(r)]).toEqual([403, 'report_scope_unsupported']);
      expect((r.body as { details: { missing: string[] } }).details.missing).toEqual(missing);
    }
  });

  test('R13 a dimension that is not marked as a scope dimension never counts, whatever its ref', async () => {
    await scopeMember(hubIs('H1'));
    const r = await read(unmarked);
    expect([r.status, code(r)]).toEqual([403, 'report_scope_unsupported']);
    expect((r.body as { details: { missing: string[] } }).details.missing).toEqual(['trips.hub']);
  });

  test('R5 roles are OR-ed as in row reads; one uncovered role refuses; an all-rows role is unrestricted', async () => {
    await scopeMember(hubIs('H1'));
    await setGrant(fx.ws, fx.tripsId, 'viewer', ['view'], { view: hubIs('H2') });
    try {
      expect(hubs(await read(scoped))).toEqual(['H1', 'H2']);
      await setGrant(fx.ws, fx.tripsId, 'viewer', ['view'], { view: { '==': [{ var: 'row.km' }, 1] } });
      expect(code(await read(scoped))).toBe('report_scope_unsupported');
      await setGrant(fx.ws, fx.tripsId, 'viewer', ['view']);
      expect(hubs(await read(scoped))).toEqual(['H1', 'H2', 'H3', 'H4', 'H5', null]);
    } finally {
      await setGrant(fx.ws, fx.tripsId, 'viewer', []);
    }
  });

  test('R6/R7 a rollup counts only the scoped groups, and its total is the sum of what the reader sees', async () => {
    await scopeMember({ or: [hubIs('H1'), hubIs('H3')] });
    const plain = body(await read(scoped));
    const sum = plain.rows.reduce((a, r) => a + Number(r.n), 0);
    const byGrade = body(await read(scoped, '?groupBy=grade'));
    expect(byGrade.rows.reduce((a, r) => a + Number(r.n), 0)).toBe(sum);
    const all = body(await read(scoped, '?groupBy='));
    expect(all.rows).toHaveLength(1);
    expect(Number(all.rows[0]!.n)).toBe(sum);
    const full = body(await as('alice').get(`/v1/reports/${scoped}/rows?groupBy=`));
    expect(Number(full.rows[0]!.n)).toBeGreaterThan(sum);
  });

  test('R8 a filter, a cell or a cursor of another reader cannot widen the read', async () => {
    await scopeMember(hubIs('H1'));
    const other = Buffer.from(JSON.stringify([{ column: 'hub', op: 'eq', value: 'H2' }])).toString('base64url');
    const f = await read(scoped, `?filters=${other}`);
    expect([f.status, body(f).rows]).toEqual([200, []]);
    const cursor = body(await as('alice').get(`/v1/reports/${scoped}/rows?limit=2`)).nextCursor;
    expect(cursor).toBeTruthy();
    const r = await read(scoped, `?after=${encodeURIComponent(cursor!)}`);
    expect(r.status).toBe(200);
    expect(hubs(r).filter((h) => h !== 'H1')).toEqual([]);
    const cell = Buffer.from(JSON.stringify({ hub: 'H2' })).toString('base64url');
    const c = await read(scoped, `?cell=${cell}`);
    expect([c.status, body(c).rows.length]).toEqual([200, 0]);
  });

  test('R6 the CSV export holds the scoped rows only', async () => {
    await scopeMember(hubIs('H1'));
    const r = await csv();
    expect(r.status).toBe(200);
    const lines = String(r.text ?? r.body).trim().split('\r\n');
    expect(lines[0]).toBe('Hub,Grade,N');
    expect(lines.slice(1)).toHaveLength(3);
    expect(lines.slice(1).every((l) => l.startsWith('H1,'))).toBe(true);
    await scopeMember({ '==': [{ var: 'row.km' }, 1] });
    expect(code(await csv())).toBe('report_scope_unsupported');
  });

  test('R11 compare is refused for a scoped reader', async () => {
    await scopeMember(hubIs('H1'));
    const twin = await fx.makeReport('scoped_twin', { definition: withDims(true) });
    await grantReport(fx.ws, twin, 'viewer', ['view']);
    const r = await as('carol').get(`/v1/reports/${scoped}/diff?against=${twin}&keys=hub`);
    expect([r.status, code(r)]).toEqual([403, 'report_scope_unsupported']);
  });

  test('R12 my-reports and the Access tab agree with a read', async () => {
    await scopeMember(hubIs('H1'));
    const mine = async () => ((await as('carol').get(`/v1/workspaces/${fx.ws}/my-reports`)).body as { id: string }[]).map((x) => x.id);
    expect(await mine()).toContain(scoped);
    expect(await mine()).not.toContain(unmarked);
    await adminSql(`delete from public.report_access where workspace_id = $1 and report_id = $2`, [fx.ws, scoped]);
    await grantReport(fx.ws, scoped, 'member', ['view']);
    try {
      const cov = ReportAccessDTOSchema.parse((await as('bob').get(`/v1/reports/${scoped}/access`)).body).coverage;
      expect(cov.find((c) => c.roleKey === 'member')).toMatchObject({ ok: true, reasons: [] });
      await grantReport(fx.ws, unmarked, 'member', ['view']);
      const bad2 = ReportAccessDTOSchema.parse((await as('bob').get(`/v1/reports/${unmarked}/access`)).body).coverage;
      expect(bad2.find((c) => c.roleKey === 'member')).toMatchObject({ ok: false, reasons: ['scope_unsupported:trips'] });
    } finally {
      await adminSql(`delete from public.report_access where workspace_id = $1 and report_id in ($2, $3) and role_key = 'member'`, [fx.ws, scoped, unmarked]);
    }
  });
});
