import { randomUUID } from 'node:crypto';
import { PlatformAuditEntryDTOSchema, PlatformWorkspaceDetailDTOSchema, PlatformWorkspaceSummaryDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { PLATFORM_GATE_CASES } from '../support/platform-gate-cases';
import { SEED } from '../support/tokens';

const CASES = PLATFORM_GATE_CASES.filter((c) => ['workspaces.list', 'workspaces.get', 'audit.list'].includes(c.action));

describe('[platform-admin] workspace list, detail and audit list (read)', () => {
  let t: TestApp;
  let ws: string;
  let key: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    key = (await adminSql<{ key: string }>(`select key from public.workspaces where id = $1`, [ws]))[0].key;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the gate matrix has the three read routes; 401 without a token, not_platform_member for a workspace owner', async () => {
    expect(CASES).toHaveLength(3);
    for (const c of CASES) {
      expect((await http().get(c.path())).status).toBe(401);
      expect((await as('alice').get(c.path())).body.code).toBe('not_platform_member');
      expect((await as('vera').get(c.path())).status).toBe(200);
    }
  });

  test('a viewer lists every workspace: keyset pages, status filter, q by name prefix, slug prefix and exact owner email', async () => {
    const r = await as('vera').get('/v1/platform/workspaces?limit=1').expect(200);
    expect(r.body.items).toHaveLength(1);
    PlatformWorkspaceSummaryDTOSchema.strict().parse(r.body.items[0]);
    expect(r.body.nextCursor).toEqual(expect.any(String));
    const next = await as('vera').get(`/v1/platform/workspaces?limit=1&before=${encodeURIComponent(r.body.nextCursor)}`).expect(200);
    expect(next.body.items[0].id).not.toBe(r.body.items[0].id);
    const glob = await as('vera').get('/v1/platform/workspaces?q=glob').expect(200);
    expect(glob.body.items.map((w: { slug: string }) => w.slug)).toContain('globex-test');
    expect((await as('vera').get('/v1/platform/workspaces?q=zed@')).body.items).toHaveLength(0);
    const byOwner = await as('vera').get('/v1/platform/workspaces?q=ALICE@example.com').expect(200);
    expect(byOwner.body.items.map((w: { id: string }) => w.id)).toContain(ws);
    expect((await as('vera').get('/v1/platform/workspaces?status=deleting&limit=200')).body.items.every((w: { status: string }) => w.status === 'deleting')).toBe(true);
    expect((await as('vera').get('/v1/platform/workspaces?limit=0')).status).toBe(422);
  });

  test('detail returns counts and the key; unknown id 404; slug 400; the summary has no key', async () => {
    const d = (await as('vera').get(`/v1/platform/workspaces/${ws}`).expect(200)).body;
    PlatformWorkspaceDetailDTOSchema.strict().parse(d);
    expect(d.key).toBe(key);
    expect(d.counts.members).toBeGreaterThanOrEqual(1);
    expect(d.ownerEmail).toBe('alice@example.com');
    const list = await as('vera').get('/v1/platform/workspaces?limit=200');
    expect(JSON.stringify(list.body)).not.toContain(`"key"`);
    expect((await as('vera').get(`/v1/platform/workspaces/${randomUUID()}`)).status).toBe(404);
    expect((await as('vera').get('/v1/platform/workspaces/globex')).body.code).toBe('validation_failed');
  });

  test('a tenant never sees the key: GET /v1/workspaces and /me carry none (a _2 suffixed key included)', async () => {
    const dup = await as('alice').post('/v1/workspaces').send({ name: 'Key Suffix Co' }).expect(201);
    const dup2 = await as('alice').post('/v1/workspaces').send({ name: 'Key Suffix Co' }).expect(201);
    const keys = await adminSql<{ key: string }>(`select key from public.workspaces where id in ($1, $2) order by created_at`, [dup.body.id, dup2.body.id]);
    expect(keys[1].key).toMatch(/_2$/);
    const bodies = JSON.stringify([
      (await as('alice').get('/v1/workspaces')).body,
      (await as('alice').get(`/v1/workspaces/${dup2.body.id}/me`)).body,
    ]);
    for (const k of keys.map((x) => x.key).concat(key)) expect(bodies).not.toContain(k);
    expect((await as('vera').get(`/v1/platform/workspaces/${dup2.body.id}`)).body.key).toBe(keys[1].key);
    await adminSql(`delete from public.workspaces where id in ($1, $2)`, [dup.body.id, dup2.body.id]);
  });

  test('no tenant content: table names, column keys, row values and member emails are absent from list, detail and audit bodies', async () => {
    const tbl = await makeTable(ws, 'alice', 'secret_project_table', [{ key: 'codename', label: 'Codename', type: 'text' }]);
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { codename: 'NIGHTINGALE' } });
    const bodies = JSON.stringify([
      (await as('pat').get('/v1/platform/workspaces?limit=200')).body,
      (await as('pat').get(`/v1/platform/workspaces/${ws}`)).body,
      // the audit's actors are platform users (their email is the actor snapshot), never workspace members
      JSON.parse(JSON.stringify((await as('pat').get('/v1/platform/audit?limit=200')).body), (k, v) => (k === 'actorEmail' ? null : v)),
    ]);
    for (const needle of ['secret_project_table', 'codename', 'NIGHTINGALE', 'carol@example.com']) expect(bodies).not.toContain(needle);
  });

  test('audit list: newest first, keyset, action prefix and workspace filters, entries match the contract; a read writes nothing', async () => {
    await as('quinn').post(`/v1/platform/workspaces/${ws}/suspend`).send({ reason: 'audit list check' }).expect(200);
    await as('quinn').post(`/v1/platform/workspaces/${ws}/resume`).send({ reason: 'audit list check' }).expect(200);
    const before = (await adminSql<{ n: number }>(`select count(*)::int as n from public.platform_audit_log`))[0].n;
    const r = await as('vera').get(`/v1/platform/audit?workspace=${ws}&action=platform.workspace.&limit=50`).expect(200);
    expect(r.body.items.length).toBeGreaterThanOrEqual(2);
    r.body.items.forEach((e: unknown) => PlatformAuditEntryDTOSchema.parse(e));
    const times = r.body.items.map((e: { createdAt: string }) => e.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    expect(r.body.items.every((e: { action: string }) => e.action.startsWith('platform.workspace.'))).toBe(true);
    const one = await as('vera').get(`/v1/platform/audit?workspace=${ws}&limit=1`).expect(200);
    const two = await as('vera').get(`/v1/platform/audit?workspace=${ws}&limit=1&before=${encodeURIComponent(one.body.nextCursor)}`).expect(200);
    expect(two.body.items[0].id).not.toBe(one.body.items[0].id);
    expect((await adminSql<{ n: number }>(`select count(*)::int as n from public.platform_audit_log`))[0].n).toBe(before);
    expect(SEED.users.vera).toBeDefined();
  });
});
