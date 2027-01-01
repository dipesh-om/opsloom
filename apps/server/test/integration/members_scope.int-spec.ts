// SP-CB-05: a role can confine `manage_members` to the holder's team (design sp-cb-05-scoped-member-management.md).
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, defineAttr, dropCreatedWorkspaces, makeWorkspace, roleKeysOf, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[access] scoped member management', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const { alice, carol, dave, erin, frank, gita } = SEED.users;
  const reportsTo = async (ws: string, user: string, boss: string | null) =>
    adminSql(`update public.workspace_members set attributes = $3::jsonb where workspace_id = $1 and user_id = $2`, [ws, user, JSON.stringify(boss ? { reports_to: boss } : {})]);
  const memberPath = (ws: string, user: string) => `/v1/workspaces/${ws}/members/${user}`;

  /** alice owns; carol leads dave (who leads erin); frank and gita are outside carol's line. */
  async function setup(perms: string[] = ['manage_members']) {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member', erin: 'member', frank: 'member', gita: 'member' });
    await defineAttr(ws.id, 'reports_to', 'member');
    await addRole(ws.id, 'hub_lead', perms);
    await adminSql(`update public.workspace_roles set member_scope = 'reports_to' where workspace_id = $1 and key = 'hub_lead'`, [ws.id]);
    await setRoleKeys(ws.id, 'carol', ['hub_lead']);
    await addRole(ws.id, 'clerk', []);
    await reportsTo(ws.id, dave, carol);
    await reportsTo(ws.id, erin, dave);
    await reportsTo(ws.id, gita, alice);
    return ws;
  }

  test('a scoped manager changes roles and status of members below them, at any depth, and reactivates a suspended one', async () => {
    const ws = await setup();
    expect((await as('carol').patch(memberPath(ws.id, dave)).send({ roleKeys: ['clerk'] })).status).toBe(200);
    expect(await roleKeysOf(ws.id, 'dave')).toEqual(['clerk']);
    expect((await as('carol').post(`${memberPath(ws.id, erin)}/status`).send({ status: 'suspended' })).status).toBe(200);
    expect((await as('carol').post(`${memberPath(ws.id, erin)}/status`).send({ status: 'active' })).status).toBe(200);
    expect((await as('carol').delete(memberPath(ws.id, erin))).status).toBe(204);
  });

  test('every route refuses a member outside the scope, changes nothing and audits the denial', async () => {
    const ws = await setup();
    for (const user of [frank, gita, alice]) {
      const patch = await as('carol').patch(memberPath(ws.id, user)).send({ roleKeys: ['clerk'] });
      expect(patch.status).toBe(403);
      expect((await as('carol').post(`${memberPath(ws.id, user)}/status`).send({ status: 'suspended' })).status).toBe(403);
      expect((await as('carol').delete(memberPath(ws.id, user))).status).toBe(403);
    }
    expect((await as('carol').patch(memberPath(ws.id, frank)).send({ roleKeys: ['clerk'] })).body.details).toMatchObject({ reason: 'target_outside_scope' });
    expect(await adminSql(`select role_keys, status from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, frank])).toEqual([{ role_keys: [], status: 'active' }]);
    for (const action of ['denied.member.update', 'denied.member.status', 'denied.member.remove']) {
      const denied = await adminSql(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = $2`, [ws.id, action]);
      expect([action, Number(denied[0]?.n ?? 0) >= 3]).toEqual([action, true]);
    }
  });

  test('the scope follows the reporting line: a member moved out of the team is out of scope, one moved in is in', async () => {
    const ws = await setup();
    expect((await as('carol').post(`${memberPath(ws.id, frank)}/status`).send({ status: 'suspended' })).status).toBe(403);
    await reportsTo(ws.id, frank, erin);
    expect((await as('carol').post(`${memberPath(ws.id, frank)}/status`).send({ status: 'suspended' })).status).toBe(200);
    await reportsTo(ws.id, erin, null);
    expect((await as('carol').post(`${memberPath(ws.id, frank)}/status`).send({ status: 'active' })).status).toBe(403);
  });

  test('an unscoped role next to the scoped one keeps the whole workspace (permissions are a union); owner and admin are never scoped', async () => {
    const ws = await setup();
    await addRole(ws.id, 'hr', ['manage_members']);
    await setRoleKeys(ws.id, 'carol', ['hub_lead', 'hr']);
    expect((await as('carol').post(`${memberPath(ws.id, frank)}/status`).send({ status: 'suspended' })).status).toBe(200);
    expect((await as('alice').post(`${memberPath(ws.id, frank)}/status`).send({ status: 'active' })).status).toBe(200);
  });

  test('a scope whose attribute was deleted manages nobody', async () => {
    const ws = await setup();
    await adminSql(`delete from public.workspace_attributes where workspace_id = $1 and key = 'reports_to'`, [ws.id]);
    expect((await as('carol').post(`${memberPath(ws.id, dave)}/status`).send({ status: 'suspended' })).status).toBe(403);
  });

  test('a scoped manager hands out a manage_members role only when it is scoped to their own attribute', async () => {
    const ws = await setup();
    await addRole(ws.id, 'hr', ['manage_members']);
    await addRole(ws.id, 'hub_lead2', ['manage_members']);
    await adminSql(`update public.workspace_roles set member_scope = 'reports_to' where workspace_id = $1 and key = 'hub_lead2'`, [ws.id]);
    expect((await as('carol').patch(memberPath(ws.id, dave)).send({ roleKeys: ['hr'] })).body.code).toBe('not_grantable');
    expect((await as('carol').patch(memberPath(ws.id, dave)).send({ roleKeys: ['hub_lead2'] })).status).toBe(200);
  });

  test('roles: memberScope is saved on a manage_members role naming a member attribute, and refused otherwise (validation_failed)', async () => {
    const ws = await setup();
    await defineAttr(ws.id, 'site', 'text');
    const put = (key: string, body: object) => as('alice').put(`/v1/workspaces/${ws.id}/roles/${key}`).send({ name: key, permissions: ['manage_members'], ...body });
    const ok = await put('area_lead', { memberScope: 'reports_to' });
    expect(ok.status).toBe(200);
    expect(ok.body.memberScope).toBe('reports_to');
    expect((await put('area_lead', { memberScope: null })).body.memberScope).toBeNull();
    expect((await put('area_lead', { memberScope: 'nope' })).body.code).toBe('validation_failed');
    expect((await put('area_lead', { memberScope: 'site' })).body.code).toBe('validation_failed');
    expect((await put('area_lead', { memberScope: 'reports_to', permissions: ['invite_members'] })).body.code).toBe('validation_failed');
    const list = await as('alice').get(`/v1/workspaces/${ws.id}/roles`);
    expect(list.body.find((r: { key: string }) => r.key === 'hub_lead').memberScope).toBe('reports_to');
  });

  test('roles: an omitted memberScope keeps the scope while the role has manage_members, and clears it when the role loses manage_members', async () => {
    const ws = await setup();
    const put = (body: object) => as('alice').put(`/v1/workspaces/${ws.id}/roles/hub_lead`).send({ name: 'hub_lead', ...body });
    expect((await put({ permissions: ['manage_members', 'invite_members'] })).body.memberScope).toBe('reports_to'); // omitted: kept
    expect((await put({ permissions: ['invite_members'] })).body.memberScope).toBeNull(); // no manage_members: no scope
    expect((await put({ permissions: ['manage_members'] })).body.memberScope).toBeNull(); // regained unscoped: the old scope did not come back
  });

  test('roles: an unchanged scope is not re-validated, so a role whose attribute was deleted can still be renamed; changing it is validated', async () => {
    const ws = await setup();
    await adminSql(`delete from public.workspace_attributes where workspace_id = $1 and key = 'reports_to'`, [ws.id]);
    const put = (body: object) => as('alice').put(`/v1/workspaces/${ws.id}/roles/hub_lead`).send({ name: 'Hub lead renamed', permissions: ['manage_members'], ...body });
    const renamed = await put({});
    expect(renamed.status).toBe(200);
    expect(renamed.body.memberScope).toBe('reports_to');
    expect((await put({ memberScope: 'reports_to' })).status).toBe(200); // the same scope sent back
    expect((await put({ memberScope: 'other' })).body.code).toBe('validation_failed');
  });

  test('roles: a scoped manager cannot create, widen or strip a manage_members role', async () => {
    const ws = await setup(['manage_members', 'manage_roles']);
    const put = (key: string, body: object) => as('carol').put(`/v1/workspaces/${ws.id}/roles/${key}`).send({ name: key, permissions: ['manage_members'], ...body });
    expect((await put('wide', {})).body.code).toBe('not_grantable');
    expect((await put('hub_lead', { permissions: ['manage_members', 'manage_roles'], memberScope: null })).body.code).toBe('not_grantable');
    expect((await put('narrow', { memberScope: 'reports_to' })).body.code).toBe('not_grantable');
    expect(await adminSql(`select member_scope from public.workspace_roles where workspace_id = $1 and key = 'hub_lead'`, [ws.id])).toEqual([{ member_scope: 'reports_to' }]);
  });

  test('roles: a scoped manager cannot hand a manage_members scope to roles held outside the team, the member role, or narrow or delete an unscoped one', async () => {
    const ws = await setup(['manage_members', 'manage_roles']);
    await addRole(ws.id, 'hr', ['manage_members']);
    await setRoleKeys(ws.id, 'frank', ['clerk']);
    const put = (key: string, body: object) => as('carol').put(`/v1/workspaces/${ws.id}/roles/${key}`).send({ name: key, permissions: ['manage_members'], ...body });
    // frank is outside carol's team: clerk may not become a member-management role for them
    expect((await put('clerk', { memberScope: 'reports_to' })).body.code).toBe('not_grantable');
    // every member holds the member role
    expect((await put('member', { memberScope: 'reports_to' })).body.code).toBe('not_grantable');
    // an unscoped role cannot be narrowed, rescoped or deleted
    expect((await put('hr', { permissions: [] })).body.code).toBe('not_grantable');
    expect((await put('hr', { memberScope: 'reports_to' })).body.code).toBe('not_grantable');
    expect((await as('carol').delete(`/v1/workspaces/${ws.id}/roles/hr`)).body.code).toBe('not_grantable');
    expect(await adminSql(`select key, permissions, member_scope from public.workspace_roles where workspace_id = $1 and key = any('{clerk,member,hr}') order by key`, [ws.id])).toEqual([
      { key: 'clerk', permissions: [], member_scope: null },
      { key: 'hr', permissions: ['manage_members'], member_scope: null },
      { key: 'member', permissions: [], member_scope: null },
    ]);
    // an edit that leaves manage_members and its scope alone is fine
    expect((await put('hr', { name: 'HR team' })).status).toBe(200);
  });

  test('default roles: a scoped manager cannot make a manage_members role the join default', async () => {
    const ws = await setup(['manage_members', 'manage_workspace']);
    await addRole(ws.id, 'hub_lead2', ['manage_members']);
    await adminSql(`update public.workspace_roles set member_scope = 'reports_to' where workspace_id = $1 and key = 'hub_lead2'`, [ws.id]);
    const patch = (keys: string[]) => as('carol').patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: keys });
    expect((await patch(['hub_lead2'])).body.code).toBe('not_grantable');
    expect((await patch(['clerk'])).status).toBe(200);
  });

  describe('invitations', () => {
    const invite = (ws: string, email: string, roleKeys: string[], attributes: Record<string, unknown>) =>
      as('carol').post(`/v1/workspaces/${ws}/invitations`).send({ emails: [email], role: 'member', roleKeys, attributes });
    async function scopedInviter() {
      const ws = await setup(['manage_members', 'invite_members']);
      await addRole(ws.id, 'hub_lead2', ['manage_members']);
      await adminSql(`update public.workspace_roles set member_scope = 'reports_to' where workspace_id = $1 and key = 'hub_lead2'`, [ws.id]);
      return ws;
    }

    test('a scoped inviter may give a manage_members role only to someone placed in their team', async () => {
      const ws = await scopedInviter();
      const none = await invite(ws.id, 'a1@example.test', ['hub_lead2'], {});
      expect(none.status).toBe(403);
      expect(none.body.details).toMatchObject({ reason: 'target_outside_scope' });
      expect((await invite(ws.id, 'a2@example.test', ['hub_lead2'], { reports_to: gita })).status).toBe(403);
      expect([200, 201]).toContain((await invite(ws.id, 'a3@example.test', ['hub_lead2'], { reports_to: carol })).status);
      expect([200, 201]).toContain((await invite(ws.id, 'a4@example.test', ['hub_lead2'], { reports_to: dave })).status);
      // a role without manage_members is unaffected
      expect([200, 201]).toContain((await invite(ws.id, 'a5@example.test', ['clerk'], {})).status);
    });

    test('accept re-checks: an invitation made while the inviter was unscoped is refused once they are scoped', async () => {
      const ws = await scopedInviter();
      await addRole(ws.id, 'hr', ['manage_members', 'invite_members']);
      await setRoleKeys(ws.id, 'carol', ['hub_lead', 'hr']);
      const email = (await adminSql<{ email: string }>(`select email from identity.users where id = $1`, [SEED.users.bob]))[0]!.email;
      const made = await invite(ws.id, email, ['hub_lead2'], {});
      expect([200, 201]).toContain(made.status);
      await setRoleKeys(ws.id, 'carol', ['hub_lead']);
      const accept = await as('bob').post(`/v1/invitations/${made.body[0].link.split('/').pop()}/accept`);
      expect(accept.status).toBe(403);
      expect(await adminSql(`select 1 from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.bob])).toHaveLength(0);
    });

    const bobEmail = async () => (await adminSql<{ email: string }>(`select email from identity.users where id = $1`, [SEED.users.bob]))[0]!.email;
    const acceptOf = (made: { body: { link: string }[] }) => as('bob').post(`/v1/invitations/${made.body[0]!.link.split('/').pop()}/accept`);
    const bobIn = async (ws: string) => (await adminSql(`select 1 from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users.bob])).length;
    /** carol holds hub_lead (reports_to) and mentor_lead (mentor); hub_lead3 is scoped to mentor. */
    async function twoScopes() {
      const ws = await scopedInviter();
      await defineAttr(ws.id, 'mentor', 'member');
      await addRole(ws.id, 'mentor_lead', ['manage_members']);
      await addRole(ws.id, 'hub_lead3', ['manage_members']);
      await adminSql(`update public.workspace_roles set member_scope = 'mentor' where workspace_id = $1 and key in ('mentor_lead', 'hub_lead3')`, [ws.id]);
      await setRoleKeys(ws.id, 'carol', ['hub_lead', 'mentor_lead']);
      return ws;
    }

    test('the invitee is placed along the granted role\'s own scope key, not any key of the inviter', async () => {
      const ws = await twoScopes();
      const wrong = await invite(ws.id, 'p1@example.test', ['hub_lead3'], { reports_to: carol });
      expect(wrong.status).toBe(403);
      expect(wrong.body.details).toMatchObject({ reason: 'target_outside_scope' });
      expect([200, 201]).toContain((await invite(ws.id, 'p2@example.test', ['hub_lead3'], { mentor: carol })).status);
    });

    test('accept re-checks the scope key: an inviter who has since lost the role carrying it cannot give the role', async () => {
      const ws = await twoScopes();
      const made = await invite(ws.id, await bobEmail(), ['hub_lead3'], { mentor: carol });
      expect([200, 201]).toContain(made.status);
      await setRoleKeys(ws.id, 'carol', ['hub_lead']);
      const accept = await acceptOf(made);
      expect(accept.status).toBe(403);
      expect(accept.body.code).toBe('not_grantable');
      expect(await bobIn(ws.id)).toBe(0);
    });

    test.each([
      ['a scoped manage_members role', 'hub_lead2', { reports_to: carol }, 403],
      ['an unscoped manage_members role', 'hr', {}, 403],
      ['a role without manage_members', 'clerk', {}, 201],
    ])('accept with the inviter removed: %s (consistent with a suspended inviter)', async (_label, role, attributes, expected) => {
      const ws = await scopedInviter();
      await addRole(ws.id, 'hr', ['manage_members', 'invite_members']);
      await setRoleKeys(ws.id, 'carol', ['hub_lead', 'hr']);
      const made = await invite(ws.id, await bobEmail(), [role], attributes);
      expect([200, 201]).toContain(made.status);
      await adminSql(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, carol]);
      const accept = await acceptOf(made);
      if (expected === 403) {
        expect(accept.status).toBe(403);
        expect(await bobIn(ws.id)).toBe(0);
      } else {
        expect([200, 201]).toContain(accept.status);
        expect(await bobIn(ws.id)).toBe(1);
      }
    });
  });

  test('the team reaches ten levels and no further (fail closed beyond)', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member', erin: 'member', frank: 'member', gita: 'member', hari: 'member', isha: 'member', jaya: 'member', kiran: 'member', leela: 'member', mohan: 'member', bob: 'member' });
    await defineAttr(ws.id, 'reports_to', 'member');
    await addRole(ws.id, 'hub_lead', ['manage_members']);
    await adminSql(`update public.workspace_roles set member_scope = 'reports_to' where workspace_id = $1 and key = 'hub_lead'`, [ws.id]);
    await setRoleKeys(ws.id, 'carol', ['hub_lead']);
    // carol <- dave <- erin <- ... : mohan is level 10, bob level 11
    const line = [carol, ...(['dave', 'erin', 'frank', 'gita', 'hari', 'isha', 'jaya', 'kiran', 'leela', 'mohan', 'bob'] as const).map((u) => SEED.users[u])];
    for (let i = 1; i < line.length; i++) await reportsTo(ws.id, line[i]!, line[i - 1]!);
    expect(line.length).toBe(12);
    expect((await as('carol').post(`${memberPath(ws.id, line[10]!)}/status`).send({ status: 'suspended' })).status).toBe(200); // level 10
    expect((await as('carol').post(`${memberPath(ws.id, line[11]!)}/status`).send({ status: 'suspended' })).status).toBe(403); // level 11
  });
});
