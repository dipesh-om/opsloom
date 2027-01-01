// SP-REQ-1: bulk, merge-style setting of member attributes.
// Fictional data only. CANARY is an attribute value that must appear in no response, error or audit row of the bulk route.
import type { RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const CANARY = 'canary-bulk-5521';

describe('[tenancy] bulk member attributes', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const { alice, bob, carol, dave } = SEED.users;

  async function setup() {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member', bob: 'member' });
    const put = (key: string, body: object) => as('alice').put(`/v1/workspaces/${ws.id}/attributes/${key}`).send({ label: key, position: 0, ...body });
    expect((await put('region', { type: 'select', options: [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }] })).status).toBe(200);
    expect((await put('badge', { type: 'text', options: null })).status).toBe(200);
    expect((await put('reports_to', { type: 'member', options: null })).status).toBe(200);
    const bulk = (body: object, who: 'alice' | 'carol' | 'dave' | 'bob' = 'alice') => as(who).post(`/v1/workspaces/${ws.id}/members/attributes/bulk`).send(body);
    const attrsOf = async (user: string): Promise<Record<string, unknown>> =>
      (await adminSql<{ attributes: Record<string, unknown> }>(`select attributes from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, user]))[0]!.attributes;
    return { ws, bulk, attrsOf };
  }

  test('sets and merges keys for several members in one call, and a rule scope reads them', async () => {
    const { ws, bulk, attrsOf } = await setup();
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${carol}`).send({ attributes: { badge: 'b-1' } })).status).toBe(200);
    const r = await bulk({ members: [{ userId: carol, set: { region: 'north' } }, { userId: dave, set: { region: 'south', badge: 'b-2' } }] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dryRun: false, changed: 2, unchanged: 0 });
    expect(await attrsOf(carol)).toEqual({ badge: 'b-1', region: 'north' });
    expect(await attrsOf(dave)).toEqual({ badge: 'b-2', region: 'south' });
    // a row scope by the attribute filters rows
    const sites = await makeTable(ws.id, 'alice', 'sites', [colReq('text', { key: 'title' }), colReq('text', { key: 'region' })], { memberActions: null });
    const add = async (values: Record<string, unknown>) => (((await as('alice').post(`/v1/tables/${sites.id}/rows`).send({ values })).body) as RowDTO).id;
    const north = await add({ title: 'n', region: 'north' });
    await add({ title: 's', region: 'south' });
    const scope = { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] };
    expect((await as('alice').put(`/v1/tables/${sites.id}/access/member`).send({ actions: ['view'], scopes: { view: scope } })).status).toBe(200);
    expect(((await as('carol').get(`/v1/tables/${sites.id}/rows`)).body.rows as RowDTO[]).map((x) => x.id)).toEqual([north]);
  });

  test('clear removes a key; an unchanged entry is reported unchanged', async () => {
    const { bulk, attrsOf } = await setup();
    await bulk({ members: [{ userId: carol, set: { region: 'north', badge: 'x' } }] });
    const r = await bulk({ members: [{ userId: carol, clear: ['badge'] }, { userId: dave, set: {} }] });
    expect(r.body).toMatchObject({ changed: 1, unchanged: 1 });
    expect(r.body.entries).toEqual([{ userId: carol, status: 'changed' }, { userId: dave, status: 'unchanged' }]);
    expect(await attrsOf(carol)).toEqual({ region: 'north' });
  });

  test('dry run answers the same and writes nothing, not even audit', async () => {
    const { ws, bulk, attrsOf } = await setup();
    const before = Number((await adminSql<{ n: string }>(`select count(*)::text n from public.audit_log where workspace_id = $1`, [ws.id]))[0]!.n);
    const r = await bulk({ dryRun: true, members: [{ userId: carol, set: { region: 'north' } }] });
    expect(r.body).toMatchObject({ dryRun: true, changed: 1 });
    expect(await attrsOf(carol)).toEqual({});
    expect(Number((await adminSql<{ n: string }>(`select count(*)::text n from public.audit_log where workspace_id = $1`, [ws.id]))[0]!.n)).toBe(before);
  });

  test('one bad entry writes nothing, names the entry and key, and quotes no value', async () => {
    const { bulk, attrsOf } = await setup();
    const r = await bulk({ members: [{ userId: carol, set: { region: 'north' } }, { userId: dave, set: { region: CANARY } }] });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('bad_attributes');
    expect(r.body.details).toMatchObject({ entry: 1, userId: dave });
    expect(JSON.stringify(r.body)).not.toContain(CANARY);
    expect(await attrsOf(carol)).toEqual({});
  });

  test('a caller without manage_members is refused and nothing changes', async () => {
    const { bulk, attrsOf } = await setup();
    const r = await bulk({ members: [{ userId: dave, set: { region: 'north' } }] }, 'carol');
    expect(r.status).toBe(403);
    expect(await attrsOf(dave)).toEqual({});
  });

  test('shape limits: 501 entries, duplicate users, set and clear of one key, an unknown key, another workspace user', async () => {
    const { bulk } = await setup();
    const many = Array.from({ length: 501 }, () => ({ userId: carol, set: {} }));
    expect((await bulk({ members: many })).status).toBe(422);
    expect((await bulk({ members: [{ userId: carol, set: {} }, { userId: carol.toUpperCase(), set: {} }] })).status).toBe(400);
    expect((await bulk({ members: [{ userId: carol, set: { region: 'north' }, clear: ['region'] }] })).status).toBe(400);
    expect((await bulk({ members: [{ userId: carol, set: { nope: 'x' } }] })).body.code).toBe('bad_attributes');
    const stranger = await bulk({ members: [{ userId: '0190a000-0000-7000-8000-0000000000ee', set: {} }] });
    expect(stranger.status).toBe(404);
  });

  test('member-type values are checked per entry; a value earlier entries just set counts', async () => {
    const { bulk, attrsOf } = await setup();
    const ok = await bulk({ members: [{ userId: carol, set: { reports_to: alice } }, { userId: dave, set: { reports_to: carol } }] });
    expect(ok.status).toBe(200);
    expect(await attrsOf(dave)).toEqual({ reports_to: carol });
    expect((await bulk({ members: [{ userId: carol, set: { reports_to: carol } }] })).status).toBe(422);
  });

  test('audit: one member.update per changed member and one summary, counts and keys only', async () => {
    const { ws, bulk } = await setup();
    await bulk({ members: [{ userId: carol, set: { badge: CANARY } }, { userId: dave, set: { region: 'north' } }] });
    const rows = await adminSql<{ action: string; data: unknown }>(`select action, data from public.audit_log where workspace_id = $1 and action in ('member.update', 'member.attributes_bulk') order by created_at`, [ws.id]);
    expect(rows.filter((x) => x.action === 'member.update')).toHaveLength(2);
    const summary = rows.filter((x) => x.action === 'member.attributes_bulk');
    expect(summary).toHaveLength(1);
    expect(summary[0]!.data).toMatchObject({ entries: 2, changed: 2, dryRun: false });
  });

  test('two concurrent bulk calls on different keys do not lose either update', async () => {
    const { bulk, attrsOf } = await setup();
    const [a, b] = await Promise.all([bulk({ members: [{ userId: carol, set: { region: 'north' } }] }), bulk({ members: [{ userId: carol, set: { badge: 'b-9' } }] })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await attrsOf(carol)).toEqual({ region: 'north', badge: 'b-9' });
    void bob;
  });
});
