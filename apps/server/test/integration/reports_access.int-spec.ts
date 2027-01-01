import { ErrorEnvelopeSchema, ReportAccessDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, setColumnLevel, setGrant } from '../support/factories';
import { DbService } from '../../src/db/db.service';
import { blankingOf } from '../../src/modules/reports/report-overrides';
import { as } from '../support/http';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

describe('[security] report access', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let rep: string;
  const code = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body).code;
  const rows = (user: 'alice' | 'bob' | 'carol' | 'dave', id = rep) => as(user).get(`/v1/reports/${id}/rows`);
  const csv = (user: 'alice' | 'carol') =>
    as(user)
      .get(`/v1/reports/${rep}/export`)
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, String(res.headers['content-type']).includes('json') ? JSON.parse(data) : data));
      });

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { bob: 'member', carol: 'member', dave: 'member' });
    await grantPermissionRole(fx.ws, 'bob', 'reports_mgr', ['manage_reports', 'manage_access']);
    await grantPermissionRole(fx.ws, 'carol', 'viewer', []);
    rep = await fx.makeReport('access_rep');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('ungranted role gets 404, not 403; the same answer as a report that does not exist', async () => {
    const r = await rows('carol');
    expect(r.status).toBe(404);
    expect(code(r)).toBe('not_found');
    expect((await rows('carol', '00000000-0000-7000-8000-000000000000')).status).toBe(404);
    expect((await as('carol').get(`/v1/reports/${rep}/export`)).status).toBe(404);
  });

  test('owner and admin bypass the grants', async () => {
    expect((await rows('alice')).status).toBe(200);
  });

  test('the list answers a role without manage_reports with the reports it may read, and nothing else', async () => {
    const seen = await fx.makeReport('listed_rep');
    const hidden = await fx.makeReport('unlisted_rep');
    await grantReport(fx.ws, seen, 'viewer', ['view']);
    const ids = async (user: 'alice' | 'carol') => {
      const r = await as(user).get(`/v1/workspaces/${fx.ws}/reports`);
      expect(r.status).toBe(200);
      return (r.body as { id: string }[]).map((x) => x.id);
    };
    const carol = await ids('carol');
    expect(carol).toContain(seen);
    expect(carol).not.toContain(hidden);
    expect(await ids('alice')).toEqual(expect.arrayContaining([seen, hidden]));
  });

  test('a granted role reads; a granted role that cannot view the table gets 404', async () => {
    await grantReport(fx.ws, rep, 'viewer', ['view']);
    expect((await rows('carol')).status).toBe(200);
    await setGrant(fx.ws, fx.tripsId, 'member', []);
    try {
      const r = await rows('carol');
      expect(r.status).toBe(404);
      expect(code(r)).toBe('not_found');
    } finally {
      await setGrant(fx.ws, fx.tripsId, 'member', ['view', 'create', 'edit', 'delete']);
    }
    expect((await rows('carol')).status).toBe(200);
  });

  test('a column the report reads is hidden from the reader: 422 hidden_column, the rows are not shown', async () => {
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'hidden');
    try {
      const r = await rows('carol');
      expect(r.status).toBe(422); // `hidden_column` is a 422 code in the shared error table (the spec says 403)
      expect(code(r)).toBe('hidden_column');
      expect((await rows('alice')).status).toBe(200); // owner bypass
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'edit');
    }
    expect((await rows('carol')).status).toBe(200);
  });

  test('a hidden column the report does not read does not matter', async () => {
    await setColumnLevel(fx.ws, fx.tripsId, 'km', 'member', 'hidden');
    try {
      expect((await rows('carol')).status).toBe(200);
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'km', 'member', 'edit');
    }
  });

  test('scoped viewer: 403 report_scope_unsupported with details.missing (the dimension is not scope-marked)', async () => {
    await setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: { '==': [{ var: 'row.hub' }, 'H1'] } });
    try {
      const r = await rows('carol');
      expect(r.status).toBe(403);
      expect(code(r)).toBe('report_scope_unsupported');
      expect((r.body as { details: { missing: string[] } }).details.missing).toEqual(['trips.hub']);
      expect((await rows('alice')).status).toBe(200);
    } finally {
      await setGrant(fx.ws, fx.tripsId, 'member', ['view', 'create', 'edit', 'delete']);
    }
  });

  test('not ready: 409 report_not_ready for a draft, building or broken report (granted or admin)', async () => {
    for (const status of ['draft', 'building', 'broken']) {
      const id = await fx.makeReport(`nr_${status}`, { status, matview: false });
      await grantReport(fx.ws, id, 'viewer', ['view']);
      for (const u of ['carol', 'alice'] as const) {
        const r = await rows(u, id);
        expect([r.status, code(r)]).toEqual([409, 'report_not_ready']);
      }
    }
  });

  test('export needs the export grant (403) and export_data (403 missing_permission)', async () => {
    const r1 = await csv('carol');
    expect([r1.status, code(r1)]).toEqual([403, 'forbidden']);
    await grantReport(fx.ws, rep, 'viewer', ['view', 'export']);
    const r2 = await csv('carol');
    expect([r2.status, code(r2)]).toEqual([403, 'missing_permission']);
    await adminSql(`update public.workspace_roles set permissions = array['export_data'] where workspace_id = $1 and key = 'viewer'`, [fx.ws]);
    const r3 = await csv('carol');
    expect(r3.status).toBe(200);
    expect(String(r3.text ?? r3.body).split('\r\n')[0]).toBe('Hub,Grade,N');
    // a column hidden from the exporter refuses the export too, and nothing is streamed
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'hidden');
    try {
      const r4 = await csv('carol');
      expect([r4.status, code(r4)]).toEqual([422, 'hidden_column']);
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'edit');
    }
    await adminSql(`update public.workspace_roles set permissions = '{}' where workspace_id = $1 and key = 'viewer'`, [fx.ws]);
  });

  test('GET|PUT access: manage_reports (+ manage_access to PUT); PUT replaces grants and is audited; coverage per role', async () => {
    expect((await as('carol').get(`/v1/reports/${rep}/access`)).status).toBe(403);
    // coverage is per granted role on its own (no base role), so `viewer` needs its own view of the table
    await setGrant(fx.ws, fx.tripsId, 'viewer', ['view']);
    const before = ReportAccessDTOSchema.parse((await as('bob').get(`/v1/reports/${rep}/access`)).body);
    expect(before).toMatchObject({ overrides: [], grants: [{ roleKey: 'viewer', actions: ['view', 'export'] }], coverage: [{ roleKey: 'viewer', ok: true, reasons: [] }] });
    const put = await as('bob').put(`/v1/reports/${rep}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view'] }, { roleKey: 'member', actions: ['view'] }] });
    expect(put.status).toBe(200);
    expect(ReportAccessDTOSchema.parse(put.body).grants).toEqual([{ roleKey: 'member', actions: ['view'] }, { roleKey: 'viewer', actions: ['view'] }]);
    expect((await rows('dave')).status).toBe(200); // dave holds only the base role `member`
    const audit = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'report.access' and target_id = $2`, [fx.ws, rep]);
    expect(audit[0]!.n).toBe('1');
    // coverage reports a role that cannot read it
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'hidden');
    try {
      const cov = ReportAccessDTOSchema.parse((await as('bob').get(`/v1/reports/${rep}/access`)).body).coverage;
      expect(cov.find((c) => c.roleKey === 'member')).toMatchObject({ ok: false, reasons: ['hidden_column:trips.hub'] });
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'edit');
      await setGrant(fx.ws, fx.tripsId, 'viewer', []);
    }
  });

  test('PUT access: overrides are stored and audited but inert; floor, aggregate and role rules; a manager without manage_access is 403', async () => {
    const body = { grants: [{ roleKey: 'viewer', actions: ['view'] }] };
    const put = (user: 'alice' | 'bob', overrides: unknown[]) => as(user).put(`/v1/reports/${rep}/access`).send({ ...body, overrides });
    const ok = await put('bob', [{ measureKey: 'n', roleKey: 'viewer', kMin: 5 }]);
    expect(ok.status).toBe(200);
    expect(ReportAccessDTOSchema.parse(ok.body).overrides).toEqual([{ measureKey: 'n', roleKey: 'viewer', kMin: 5 }]);
    expect(ReportAccessDTOSchema.parse((await as('bob').get(`/v1/reports/${rep}/access`)).body).overrides).toHaveLength(1);
    const audit = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'report.hidden_override' and target_id = $2`, [fx.ws, rep]);
    expect(audit[0]!.n).toBe('1');
    // omitting `overrides` leaves them; a manager can send an owner-lowered row back unchanged
    expect((await as('bob').put(`/v1/reports/${rep}/access`).send(body)).status).toBe(200);
    expect(ReportAccessDTOSchema.parse((await as('bob').get(`/v1/reports/${rep}/access`)).body).overrides).toHaveLength(1);
    // below the floor, or null: a manager is refused, an owner may
    for (const kMin of [3, null]) {
      const r = await put('bob', [{ measureKey: 'n', roleKey: 'viewer', kMin }]);
      expect([r.status, code(r)]).toEqual([403, 'forbidden']);
    }
    expect((await put('alice', [{ measureKey: 'n', roleKey: 'viewer', kMin: 3 }])).status).toBe(200);
    expect((await put('bob', [{ measureKey: 'n', roleKey: 'viewer', kMin: 3 }])).status).toBe(200); // unchanged: no floor check
    const lowered = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'report.hidden_override.lowered' and target_id = $2`, [fx.ws, rep]);
    expect(lowered[0]!.n).toBe('1');
    expect(code(await put('alice', [{ measureKey: 'n', roleKey: 'viewer', kMin: 5 }, { measureKey: 'n', roleKey: 'viewer', kMin: 6 }]))).toBe('validation_failed');
    // unknown measure and unknown role
    expect(code(await put('alice', [{ measureKey: 'ghost', roleKey: 'viewer', kMin: 5 }]))).toBe('validation_failed');
    expect(code(await put('alice', [{ measureKey: 'n', roleKey: 'ghost', kMin: 5 }]))).toBe('unknown_role');
    // an override never lets a hidden column through: the reader still gets 422
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'hidden');
    try {
      expect((await put('alice', [{ measureKey: 'n', roleKey: 'viewer', kMin: 5 }])).status).toBe(200);
      const r = await rows('carol'); // granted through `viewer`, which now has an override on `n`
      expect([r.status, code(r)]).toEqual([422, 'hidden_column']);
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'edit');
    }
    expect((await put('alice', [])).status).toBe(200);
    const gone = await adminSql<{ n: string }>(`select count(*) n from public.report_measure_overrides where report_id = $1`, [rep]);
    expect(gone[0]!.n).toBe('0');
    const u = await as('bob').put(`/v1/reports/${rep}/access`).send({ grants: [{ roleKey: 'ghost', actions: ['view'] }] });
    expect(u.status).toBe(422);
    await grantPermissionRole(fx.ws, 'dave', 'only_reports', ['manage_reports']);
    const f = await as('dave').put(`/v1/reports/${rep}/access`).send(body);
    expect([f.status, code(f)]).toEqual([403, 'missing_permission']);
  });

  test('blankingOf: k is the larger of the workspace floor and the override ks; null rows do not blank; it is scoped to the workspace', async () => {
    const db = t.app.get(DbService);
    const plan = (ws = fx.ws, id = rep) => db.withWorker(ws, 'kmin-plan', (tx) => blankingOf(tx, ws, id));
    const put = (overrides: unknown[]) => as('alice').put(`/v1/reports/${rep}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view'] }], overrides });
    try {
      expect(await plan()).toBeUndefined(); // no override: nothing to blank
      expect((await put([{ measureKey: 'n', roleKey: 'viewer', kMin: 8 }])).status).toBe(200);
      expect(await plan()).toEqual({ blankBelow: 8, overridden: ['n'] });
      await adminSql(`update public.workspaces set settings = jsonb_set(settings, '{reports,kMinFloor}', '12', true) where id = $1`, [fx.ws]);
      expect(await plan()).toEqual({ blankBelow: 12, overridden: ['n'] }); // the floor read from the written setting
      expect((await put([{ measureKey: 'n', roleKey: 'viewer', kMin: null }])).status).toBe(200);
      expect(await plan()).toBeUndefined(); // an owner switched blanking off
      expect(await db.withWorker(fx.ws, 'kmin-plan', (tx) => blankingOf(tx, '00000000-0000-4000-8000-000000000001', rep))).toBeUndefined(); // another workspace id sees nothing
    } finally {
      await adminSql(`update public.workspaces set settings = settings #- '{reports,kMinFloor}' where id = $1`, [fx.ws]);
      await put([]);
    }
  });

  test('overrides keep their creator when unchanged; the floor is the workspace setting, moved by an owner or admin only (audited)', async () => {
    const body = { grants: [{ roleKey: 'viewer', actions: ['view'] }] };
    const put = (user: 'alice' | 'bob', overrides: unknown[]) => as(user).put(`/v1/reports/${rep}/access`).send({ ...body, overrides });
    const who = async () => (await adminSql<{ m: string; c: string }>(`select measure_key m, created_by c from public.report_measure_overrides where report_id = $1 order by measure_key`, [rep]));
    expect((await put('alice', [{ measureKey: 'n', roleKey: 'viewer', kMin: 5 }])).status).toBe(200);
    const first = await who();
    expect(first).toHaveLength(1);
    // bob saves the same row again, and changes it: the original creator stays
    expect((await put('bob', [{ measureKey: 'n', roleKey: 'viewer', kMin: 5 }])).status).toBe(200);
    expect((await put('bob', [{ measureKey: 'n', roleKey: 'viewer', kMin: 9 }])).status).toBe(200);
    expect(await who()).toEqual(first);
    // the floor: a manager with manage_workspace is refused, an owner moves it, and the new floor applies to new rows
    await grantPermissionRole(fx.ws, 'dave', 'ws_mgr', ['manage_workspace']);
    const patch = (user: 'alice' | 'dave', floor: number) => as(user).patch(`/v1/workspaces/${fx.ws}`).send({ settings: { reports: { kMinFloor: floor } } });
    const denied = await patch('dave', 8);
    expect([denied.status, code(denied)]).toEqual([403, 'forbidden']);
    expect((await patch('alice', 8)).status).toBe(200);
    const enabled = await adminSql<{ e: string; f: string }>(`select settings #>> '{reports,enabled}' e, settings #>> '{reports,kMinFloor}' f from public.workspaces where id = $1`, [fx.ws]);
    expect(enabled[0]).toEqual({ e: 'true', f: '8' }); // merged: the flag survives
    const r = await put('bob', [{ measureKey: 'n', roleKey: 'viewer', kMin: 9 }, { measureKey: 'n', roleKey: 'member', kMin: 6 }]);
    expect([r.status, code(r)]).toEqual([403, 'forbidden']); // 6 < 8 on a new row
    expect((await put('bob', [{ measureKey: 'n', roleKey: 'viewer', kMin: 9 }, { measureKey: 'n', roleKey: 'member', kMin: 8 }])).status).toBe(200);
    const audit = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'workspace.k_min_floor.changed'`, [fx.ws]);
    expect(audit[0]!.n).toBe('1');
    expect((await patch('alice', 5)).status).toBe(200);
    expect((await put('alice', [])).status).toBe(200);
  });
});
