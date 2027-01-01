import { randomUUID } from 'node:crypto';
import { AUDIT_EXPORT_LIMITS } from '../../src/modules/workspace/audit-export';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { bodyText } from '../support/stream';
import { SEED } from '../support/tokens';

jest.setTimeout(60_000);

// SP1-05 (workspace side): the export of a filtered range equals the viewer's rows; callers without view_audit + export_data can't
// export; the export is itself audited (counts and range only).

const FROM = '2020-01-01T00:00:00Z';
const TO = '2020-01-02T00:00:00Z';
const range = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}`;
const idsOfCsv = (text: string): string[] => text.trimEnd().split('\r\n').slice(1).map((l) => l.split(',')[0]);

async function seedRows(ws: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await adminSql(
      `insert into public.audit_log (workspace_id, actor_id, action, target_type, target_id, data, request_id, created_at)
       values ($1, $2, $3, 'thing', $4, $5::jsonb, $6, $7::timestamptz)`,
      [ws, SEED.users.alice, i === 0 ? '=cmd.run' : i % 2 ? 'thing.updated' : 'thing.created', `t${i}`, JSON.stringify({ i }), `exp-${randomUUID()}`, `2020-01-01T${String(10 + (i % 10)).padStart(2, '0')}:00:00.${String(i).padStart(3, '0')}Z`],
    );
  }
}

describe('[tenancy] workspace audit export', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the export of a range equals the viewer rows, in the same order, as CSV and as JSONL', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 12);
    const viewer: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await as('alice').get(`/v1/workspaces/${ws.id}/audit?limit=5${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`);
      expect(r.status).toBe(200);
      viewer.push(...r.body.items.filter((i: { createdAt: string }) => i.createdAt.startsWith('2020-01-01')).map((i: { id: string }) => i.id));
      cursor = r.body.nextCursor ?? undefined;
    } while (cursor);
    expect(viewer).toHaveLength(12);

    const csv = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?${range}`).buffer(true).parse(bodyText);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="workspace-audit-20200101-20200102\.csv"/);
    expect(idsOfCsv(csv.body)).toEqual(viewer);
    expect(csv.body).toContain("'=cmd.run"); // formula guard

    const jsonl = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?${range}&format=jsonl`).buffer(true).parse(bodyText);
    expect(jsonl.status).toBe(200);
    expect(jsonl.body.trimEnd().split('\n').map((l: string) => JSON.parse(l).id)).toEqual(viewer);
  });

  test('the viewer filters apply to the export', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 8);
    const r = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?${range}&action=thing.updated&format=jsonl`).buffer(true).parse(bodyText);
    const rows = r.body.trimEnd().split('\n').map((l: string) => JSON.parse(l));
    expect(rows).toHaveLength(4);
    expect(rows.every((x: { action: string }) => x.action === 'thing.updated')).toBe(true);
  });

  test('a range is required and must be ordered', async () => {
    const ws = await makeWorkspace('alice');
    expect((await as('alice').get(`/v1/workspaces/${ws.id}/audit/export`)).status).toBe(422);
    expect((await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?from=${encodeURIComponent(FROM)}`)).status).toBe(422);
    expect((await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?from=${encodeURIComponent(TO)}&to=${encodeURIComponent(FROM)}`)).status).toBe(422);
  });

  test('callers without both view_audit and export_data are refused and nothing is exported', async () => {
    const ws = await makeWorkspace('alice', { bob: 'member', dave: 'member', carol: 'admin' });
    await seedRows(ws.id, 2);
    await grantPermissionRole(ws.id, 'bob', 'only_export', ['export_data']);
    await grantPermissionRole(ws.id, 'dave', 'only_audit', ['view_audit']);
    for (const user of ['bob', 'dave'] as const) {
      const r = await as(user).get(`/v1/workspaces/${ws.id}/audit/export?${range}`);
      expect([user, r.status, r.body.code]).toEqual([user, 403, 'missing_permission']);
    }
    expect((await as('carol').get(`/v1/workspaces/${ws.id}/audit/export?${range}`)).status).toBe(200);
    expect((await as("erin").get(`/v1/workspaces/${ws.id}/audit/export?${range}`)).status).toBe(404);
  });

  test('the export is audited with counts and the range, never the filter values', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 3);
    const r = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?${range}&actor=${SEED.users.alice}&target=t1&format=jsonl`);
    expect(r.status).toBe(200);
    const rows = await adminSql<{ data: Record<string, unknown>; actor_id: string }>(`select data, actor_id from public.audit_log where workspace_id = $1 and action = 'audit.exported'`, [ws.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_id).toBe(SEED.users.alice);
    expect(rows[0].data).toMatchObject({ format: 'jsonl', rows: 1, });
    expect(JSON.stringify(rows[0].data)).not.toContain('t1');
    expect(JSON.stringify(rows[0].data)).not.toContain(SEED.users.alice);
  });

  describe('the synchronous cap (SP1-05a)', () => {
    const ORIGINAL = AUDIT_EXPORT_LIMITS.syncMaxRows;
    afterEach(() => {
      AUDIT_EXPORT_LIMITS.syncMaxRows = ORIGINAL;
    });

    test('[security] a range over the cap is refused before any byte, naming the fix, and the attempt is on the trail without filter values', async () => {
      const ws = await makeWorkspace('alice');
      await seedRows(ws.id, 12);
      AUDIT_EXPORT_LIMITS.syncMaxRows = 11;
      const r = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?${range}&actor=${SEED.users.alice}&format=jsonl`);
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('validation_failed');
      expect(r.body.message).toMatch(/More than 11 rows match: narrow the date range/);
      expect(r.body.details.max).toBe(11);
      expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'audit.exported'`, [ws.id])).toHaveLength(0);
      const refused = await adminSql<{ data: Record<string, unknown>; actor_id: string }>(`select data, actor_id from public.audit_log where workspace_id = $1 and action = 'audit.export_refused'`, [ws.id]);
      expect(refused).toHaveLength(1);
      expect(refused[0].actor_id).toBe(SEED.users.alice);
      expect(refused[0].data).toMatchObject({ reason: 'too_many_rows', max: 11, format: 'jsonl', filters: 1 });
      expect(JSON.stringify(refused[0].data)).not.toContain(SEED.users.alice);
    });

    test('a range of exactly the cap is served; a narrower range of a larger log is served too', async () => {
      const ws = await makeWorkspace('alice');
      await seedRows(ws.id, 12);
      AUDIT_EXPORT_LIMITS.syncMaxRows = 12;
      const ok = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?${range}&format=jsonl`).buffer(true).parse(bodyText);
      expect([ok.status, ok.body.trimEnd().split('\n')]).toEqual([200, expect.any(Array)]);
      expect(ok.body.trimEnd().split('\n')).toHaveLength(12);
      AUDIT_EXPORT_LIMITS.syncMaxRows = 5;
      const narrow = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?${range}&action=thing.created&format=jsonl`).buffer(true).parse(bodyText);
      expect(narrow.status).toBe(200);
      expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'audit.export_refused'`, [ws.id])).toHaveLength(0);
    });

    test('[access] a caller without export_data learns nothing about the size: the permission answer comes first and nothing is written', async () => {
      const ws = await makeWorkspace('alice', { bob: 'member' });
      await seedRows(ws.id, 12);
      AUDIT_EXPORT_LIMITS.syncMaxRows = 3;
      const r = await as('bob').get(`/v1/workspaces/${ws.id}/audit/export?${range}`);
      expect(r.status).toBe(403);
      expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'audit.export_refused'`, [ws.id])).toHaveLength(0);
    });
  });
});
