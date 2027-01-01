// CE-A4: the `member` attribute type (for example `reports_to`): value is the user id of an active member.
import type { RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[tenancy] member attributes', () => {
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
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member' });
    const putAttr = (key: string, body: object) => as('alice').put(`/v1/workspaces/${ws.id}/attributes/${key}`).send({ label: key, position: 0, ...body });
    expect((await putAttr('reports_to', { type: 'member', options: null })).status).toBe(200);
    const patch = (user: string, attributes: Record<string, unknown>) => as('alice').patch(`/v1/workspaces/${ws.id}/members/${user}`).send({ attributes });
    return { ws, putAttr, patch };
  }

  test('saves and echoes a member attribute; no options or source allowed', async () => {
    const { putAttr } = await setup();
    const a = await putAttr('boss', { type: 'member', options: null });
    expect(a.body).toMatchObject({ key: 'boss', type: 'member', options: null, source: null });
    expect((await putAttr('boss', { type: 'member', options: null, source: { table: '0190a000-0000-7000-8000-0000000000ff', labelColumn: 'x' } })).body.code).toBe('invalid_options');
  });

  test('a value must be an active member of this workspace, and not the member themselves', async () => {
    const { ws, patch } = await setup();
    expect((await patch(carol, { reports_to: alice.toUpperCase() })).body.attributes).toEqual({ reports_to: alice });
    const stranger = await patch(carol, { reports_to: bob }); // bob is not in this workspace
    expect(stranger.status).toBe(422);
    expect(stranger.body.details.errors).toEqual({ reports_to: 'Must be an active member' });
    expect((await patch(carol, { reports_to: 'nobody' })).body.code).toBe('bad_attributes');
    const self = await patch(carol, { reports_to: carol });
    expect(self.status).toBe(422);
    // a suspended member can't be newly chosen
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/members/${dave}/status`).send({ status: 'suspended' })).status).toBe(200);
    expect((await patch(carol, { reports_to: dave })).body.details.errors).toEqual({ reports_to: 'Must be an active member' });
  });

  test('suspending the manager keeps the value and does not block unrelated edits; removing clears it, audited', async () => {
    const { ws, patch } = await setup();
    await patch(carol, { reports_to: dave });
    const inv = await as('alice').post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: ['held@example.test'], role: 'member', roleKeys: [], attributes: { reports_to: dave } });
    expect([200, 201]).toContain(inv.status);
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/members/${dave}/status`).send({ status: 'suspended' })).status).toBe(200);
    expect((await patch(carol, { reports_to: dave })).status).toBe(200);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/members/${dave}`)).status).toBeLessThan(300);
    const left = await adminSql(`select attributes from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, carol]);
    expect(left[0]?.attributes).toEqual({});
    const audit = await adminSql<{ data: { members: string[]; invitations: string[] } }>(
      `select data from public.audit_log where workspace_id = $1 and action = 'member.attributes_cleared'`,
      [ws.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].data.members).toEqual([carol]);
    expect(audit[0].data.invitations).toHaveLength(1);
  });

  test('invitations are checked the same way', async () => {
    const { ws } = await setup();
    const invite = (attributes: Record<string, unknown>, email: string) =>
      as('alice').post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: [email], role: 'member', roleKeys: [], attributes });
    expect([200, 201]).toContain((await invite({ reports_to: alice }, 'm1@example.test')).status);
    expect((await invite({ reports_to: bob }, 'm2@example.test')).body.code).toBe('bad_attributes');
  });

  test('a row scope by the member attribute really filters rows', async () => {
    const { ws, patch } = await setup();
    const tickets = await makeTable(ws.id, 'alice', 'tickets', [colReq('text', { key: 'title' }), colReq('member', { key: 'sdm' })], { memberActions: null });
    const add = async (values: Record<string, unknown>) => (((await as('alice').post(`/v1/tables/${tickets.id}/rows`).send({ values })).body) as RowDTO).id;
    const mine = await add({ title: 'boss-owned', sdm: alice });
    await add({ title: 'other', sdm: dave });
    await add({ title: 'nobody' });
    await patch(carol, { reports_to: alice });
    const scope = { '==': [{ var: 'row.sdm' }, { var: 'actor.attributes.reports_to' }] };
    expect((await as('alice').put(`/v1/tables/${tickets.id}/access/member`).send({ actions: ['view'], scopes: { view: scope } })).status).toBe(200);
    const list = await as('carol').get(`/v1/tables/${tickets.id}/rows`);
    expect((list.body.rows as RowDTO[]).map((r) => r.id)).toEqual([mine]);
    // a member with no value sees nothing
    expect(((await as('dave').get(`/v1/tables/${tickets.id}/rows`)).body.rows as RowDTO[]).length).toBe(0);
    // compared with a text column the scope is refused at save time
    const bad = await as('alice').put(`/v1/tables/${tickets.id}/access/member`).send({ actions: ['view'], scopes: { view: { '==': [{ var: 'row.title' }, { var: 'actor.attributes.reports_to' }] } } });
    expect(bad.body.code).toBe('scope_not_compilable');
  });

  test('any membership delete (a profile cascade runs the same trigger) clears the references', async () => {
    const { ws, patch } = await setup();
    await patch(carol, { reports_to: dave });
    await adminSql(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, dave]);
    const left = await adminSql<{ attributes: object }>(`select attributes from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, carol]);
    expect(left[0]?.attributes).toEqual({});
  });

  test('invitations: suspended members are refused', async () => {
    const { ws } = await setup();
    await as('alice').post(`/v1/workspaces/${ws.id}/members/${dave}/status`).send({ status: 'suspended' });
    const r = await as('alice').post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: ['s@example.test'], role: 'member', roleKeys: [], attributes: { reports_to: dave } });
    expect(r.body.details.errors).toEqual({ reports_to: 'Must be an active member' });
  });

  test('scopes: row.id is refused; != shows every row to a member with no value', async () => {
    const { ws, patch } = await setup();
    const tickets = await makeTable(ws.id, 'alice', 'tickets', [colReq('text', { key: 'title' }), colReq('member', { key: 'sdm' })], { memberActions: null });
    const put = (scope: object) => as('alice').put(`/v1/tables/${tickets.id}/access/member`).send({ actions: ['view'], scopes: { view: scope } });
    expect((await put({ '==': [{ var: 'row.id' }, { var: 'actor.attributes.reports_to' }] })).body.code).toBe('scope_not_compilable');
    await as('alice').post(`/v1/tables/${tickets.id}/rows`).send({ values: { title: 'a', sdm: alice } });
    await as('alice').post(`/v1/tables/${tickets.id}/rows`).send({ values: { title: 'b', sdm: dave } });
    expect((await put({ '!=': [{ var: 'row.sdm' }, { var: 'actor.attributes.reports_to' }] })).status).toBe(200);
    await patch(carol, {});
    expect(((await as('carol').get(`/v1/tables/${tickets.id}/rows`)).body.rows as RowDTO[]).length).toBe(2); // no value: != is true
  });
});
