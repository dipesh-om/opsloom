// CE-A3 A3.3a, tightened by SP-CB-09: the `unmask_data` permission. Held by no one implicitly (owner/admin included), grantable through a custom role, but nobody
// can add it to a role they hold themselves, and every grant is audited.
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';
import { createTestApp, type TestApp } from '../support/app';
import { as } from '../support/http';

describe('[security] [access] unmask_data permission', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const put = (ws: string, key: string, permissions: string[], who: 'alice' | 'carol' = 'alice') =>
    as(who).put(`/v1/workspaces/${ws}/roles/${key}`).send({ name: key, permissions });
  const audits = (ws: string, action: string) =>
    adminSql<{ target_id: string; data: Record<string, unknown> }>(`select target_id, data from public.audit_log where workspace_id = $1 and action = $2 order by id`, [ws, action]);
  const grants = async (ws: string) =>
    adminSql<{ target_id: string; data: { roleKey: string } }>(`select target_id, data from public.audit_log where workspace_id = $1 and action = 'role.unmask_data_granted' order by id`, [ws]);

  test('the permission is in the catalog (27th) and a role can carry it', async () => {
    const ws = await makeWorkspace('alice');
    const r = await put(ws.id, 'revealer', ['unmask_data']);
    expect(r.status).toBe(200);
    expect(r.body.permissions).toEqual(['unmask_data']);
  });

  test('[security] an editor cannot add unmask_data to a role they hold, even an owner; nothing is written or audited', async () => {
    const ws = await makeWorkspace('alice');
    await grantPermissionRole(ws.id, 'alice', 'self', ['export_data']);
    const before = (await as('alice').get(`/v1/workspaces/${ws.id}/roles`)).body;
    const denied = await put(ws.id, 'self', ['export_data', 'unmask_data']);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('self_grant_forbidden');
    expect((await as('alice').get(`/v1/workspaces/${ws.id}/roles`)).body).toEqual(before);
    expect(await grants(ws.id)).toEqual([]);
  });

  test('granting to a role the editor does not hold works and is audited; re-saving it is not re-audited', async () => {
    const ws = await makeWorkspace('alice');
    expect((await put(ws.id, 'revealer', ['unmask_data'])).status).toBe(200);
    expect((await put(ws.id, 'revealer', ['unmask_data'])).status).toBe(200);
    const g = await grants(ws.id);
    expect(g.map((x) => x.data.roleKey)).toEqual(['revealer']);
  });

  test('[security] removing the permission from a role the editor holds is not blocked', async () => {
    const ws = await makeWorkspace('alice');
    await grantPermissionRole(ws.id, 'alice', 'self', ['unmask_data']);
    expect((await put(ws.id, 'self', ['export_data'])).status).toBe(200);
  });

  test('[security] a role editor without unmask_data cannot add it (not_grantable), no grant audit row', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'rm', ['manage_roles']);
    await addRole(ws.id, 'other', []);
    const r = await put(ws.id, 'other', ['unmask_data'], 'carol');
    expect([r.status, r.body.code]).toEqual([403, 'not_grantable']);
    expect(await grants(ws.id)).toEqual([]);
  });

  test('[security] base-role branch: a non-admin cannot add it to member, which they hold', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'rm', ['manage_roles', 'unmask_data']);
    const r = await put(ws.id, 'member', ['unmask_data'], 'carol');
    expect([r.status, r.body.code]).toEqual([403, 'self_grant_forbidden']);
    expect(await grants(ws.id)).toEqual([]);
  });

  test('[security] a manage_members holder without unmask_data cannot assign a role that carries it', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member', bob: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'hr', ['manage_members']);
    await put(ws.id, 'revealer', ['unmask_data']);
    const r = await as('carol').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.bob}`).send({ roleKeys: ['revealer'] });
    expect([r.status, r.body.code]).toEqual([403, 'not_grantable']);
  });

  test('[security] regression guard: an admin cannot give themselves a role that carries unmask_data (only the owner can change admins); the owner can, and it is audited', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    await put(ws.id, 'revealer', ['unmask_data']);
    const own = await as('bob').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.bob}`).send({ roleKeys: ['revealer'] });
    expect([own.status, own.body.code]).toEqual([403, 'forbidden']);
    expect((await audits(ws.id, 'member.update')).length).toBe(0);
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.bob}`).send({ roleKeys: ['revealer'] })).status).toBe(200);
    expect((await audits(ws.id, 'member.update')).map((x) => x.data)).toEqual([expect.objectContaining({ addedRoleKeys: ['revealer'], grantsUnmask: true })]);
  });

  test('[security] assigning and removing a carrier role is audited with the role keys and a grantsUnmask flag', async () => {
    const ws = await makeWorkspace('alice', { bob: 'member' });
    await put(ws.id, 'revealer', ['unmask_data']);
    const url = `/v1/workspaces/${ws.id}/members/${SEED.users.bob}`;
    expect((await as('alice').patch(url).send({ roleKeys: ['revealer'] })).status).toBe(200);
    expect((await as('alice').patch(url).send({ roleKeys: [] })).status).toBe(200);
    const u = (await audits(ws.id, 'member.update')).map((x) => x.data);
    expect(u).toEqual([
      expect.objectContaining({ addedRoleKeys: ['revealer'], removedRoleKeys: [], grantsUnmask: true, revokesUnmask: false }),
      expect.objectContaining({ addedRoleKeys: [], removedRoleKeys: ['revealer'], grantsUnmask: false, revokesUnmask: true }),
    ]);
  });

  test('[security] removing the permission from a role, and deleting a role that carries it, write role.unmask_data_revoked', async () => {
    const ws = await makeWorkspace('alice');
    await put(ws.id, 'role_a', ['unmask_data']);
    await put(ws.id, 'role_b', ['unmask_data']);
    expect((await put(ws.id, 'role_a', ['export_data'])).status).toBe(200);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/role_b`)).status).toBe(204);
    const rev = await audits(ws.id, 'role.unmask_data_revoked');
    expect(rev.map((x) => [x.target_id, x.data.reason ?? null])).toEqual([['role_a', null], ['role_b', 'role_deleted']]);
  });

  test('[security] SP-CB-09: promotion and demotion across the admin line no longer flag grantsUnmask / revokesUnmask (admin holds no implicit unmask), role from/to still audited', async () => {
    const ws = await makeWorkspace('alice', { bob: 'member' });
    const url = `/v1/workspaces/${ws.id}/members/${SEED.users.bob}`;
    expect((await as('alice').patch(url).send({ role: 'admin' })).status).toBe(200);
    expect((await as('alice').patch(url).send({ role: 'member' })).status).toBe(200);
    const u = (await audits(ws.id, 'member.update')).map((x) => x.data);
    expect(u).toEqual([
      expect.objectContaining({ role: { from: 'member', to: 'admin' }, grantsUnmask: false, revokesUnmask: false }),
      expect.objectContaining({ role: { from: 'admin', to: 'member' }, grantsUnmask: false, revokesUnmask: false }),
    ]);
  });

  test('[security] SP-CB-09: a carrier role cannot be a workspace default role (every self-service joiner would get it); an admin cannot reach unmask through the default-role route', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    // bob (admin) makes a carrier role: he does not hold it, so the self-grant rule lets him
    expect((await as('bob').put(`/v1/workspaces/${ws.id}/roles/sneak`).send({ name: 'sneak', permissions: ['unmask_data'] })).status).toBe(200);
    await addRole(ws.id, 'plain', []);
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: ['plain'] })).status).toBe(200);
    for (const who of ['bob', 'alice'] as const) {
      const r = await as(who).patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: ['plain', 'sneak'] });
      expect([r.status, r.body.code]).toEqual([403, 'forbidden']);
    }
    const [{ keys }] = await adminSql<{ keys: string[] }>(`select default_role_keys as keys from public.workspaces where id = $1`, [ws.id]);
    expect(keys).toEqual(['plain']);
  });

  test('[security] SP-CB-09: the editable system member role carrying unmask_data makes demotion grant it and promotion revoke it, and the audit says so', async () => {
    const ws = await makeWorkspace('alice', { bob: 'member' });
    expect((await put(ws.id, 'member', ['unmask_data'])).status).toBe(200);
    const url = `/v1/workspaces/${ws.id}/members/${SEED.users.bob}`;
    expect((await as('alice').patch(url).send({ role: 'admin' })).status).toBe(200); // admins drop the system member row: loses it
    expect((await as('alice').patch(url).send({ role: 'member' })).status).toBe(200); // gains it back
    const u = (await audits(ws.id, 'member.update')).map((x) => x.data);
    expect(u).toEqual([
      expect.objectContaining({ role: { from: 'member', to: 'admin' }, grantsUnmask: false, revokesUnmask: true }),
      expect.objectContaining({ role: { from: 'admin', to: 'member' }, grantsUnmask: true, revokesUnmask: false }),
    ]);
  });
});
