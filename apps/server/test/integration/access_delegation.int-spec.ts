// CE-A5 §6: who may set `reports_to`. carol holds a delegated manage_members + invite_members role; dave reports to
// carol, erin to dave (so carol's team is dave and erin); frank is outside any line.
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { derivedLimits } from '../../src/modules/access/scope/derived';

describe('[security] [access] reports_to delegation (CE-A5)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const { carol, dave, erin, frank } = SEED.users;

  async function setup() {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member', erin: 'member', frank: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'hr', ['manage_members', 'invite_members']);
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/attributes/reports_to`).send({ label: 'reports_to', position: 0, type: 'member', options: null })).status).toBe(200);
    const patchAs = (who: 'alice' | 'carol', user: string, attributes: Record<string, unknown>) => as(who).patch(`/v1/workspaces/${ws.id}/members/${user}`).send({ attributes });
    expect((await patchAs('alice', dave, { reports_to: carol })).status).toBe(200);
    expect((await patchAs('alice', erin, { reports_to: dave })).status).toBe(200);
    const inviteAs = (who: 'alice' | 'carol', email: string, attributes: Record<string, unknown>) =>
      as(who).post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: [email], role: 'member', roleKeys: [], attributes });
    const denied = (action = 'member.attributes_denied') =>
      adminSql<{ actor_id: string; data: Record<string, unknown> }>(`select actor_id, data from audit_log where workspace_id = $1 and action = $2 order by created_at, id`, [ws.id, action]);
    return { ws, patchAs, inviteAs, denied };
  }

  test('a delegate cannot pull an outsider into their team', async () => {
    const { patchAs, denied } = await setup();
    const r = await patchAs('carol', frank, { reports_to: carol });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('forbidden');
    expect(await denied()).toEqual([{ actor_id: carol, data: { key: 'reports_to', reason: 'target_outside_team' } }]);
  });

  test('a delegate cannot move a team member out to a stranger', async () => {
    const { patchAs, denied } = await setup();
    expect((await patchAs('carol', erin, { reports_to: frank })).status).toBe(403);
    expect(await denied()).toEqual([{ actor_id: carol, data: { key: 'reports_to', reason: 'value_outside_team' } }]);
  });

  test('edits inside the team are allowed and the change is audited with old and new values', async () => {
    const { ws, patchAs } = await setup();
    expect((await patchAs('carol', erin, { reports_to: carol })).status).toBe(200); // team member, to the caller
    expect((await patchAs('carol', erin, { reports_to: dave })).status).toBe(200); // back, to a team member
    expect((await patchAs('carol', erin, {})).status).toBe(200); // cleared
    const rows = await adminSql<{ data: { member_attributes?: Record<string, unknown> } }>(
      `select data from audit_log where workspace_id = $1 and action = 'member.update' and target_id = $2 order by created_at, id`,
      [ws.id, erin],
    );
    // setup's own edit (alice) is first; then carol's three
    expect(rows.slice(-3).map((r) => r.data.member_attributes)).toEqual([
      { reports_to: { from: dave, to: carol } },
      { reports_to: { from: carol, to: dave } },
      { reports_to: { from: dave, to: null } },
    ]);
  });

  test('self-edit stays refused', async () => {
    const { patchAs } = await setup();
    expect((await patchAs('carol', carol, { reports_to: dave })).body.code).toBe('self_edit');
  });

  test('owners and admins are unrestricted', async () => {
    const { patchAs } = await setup();
    expect((await patchAs('alice', frank, { reports_to: erin })).status).toBe(200);
    expect((await patchAs('alice', erin, { reports_to: frank })).status).toBe(200);
  });

  test('an edit that leaves reports_to alone is not blocked for an outsider target', async () => {
    const { ws, patchAs } = await setup();
    expect((await patchAs('carol', frank, {})).status).toBe(200);
    expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'member.attributes_denied'`, [ws.id])).toHaveLength(0);
  });

  test('an invitation carrying reports_to follows the same rule at create', async () => {
    const { inviteAs, denied } = await setup();
    expect((await inviteAs('carol', 'a1@example.test', { reports_to: frank })).status).toBe(403);
    expect([200, 201]).toContain((await inviteAs('carol', 'a2@example.test', { reports_to: erin })).status);
    expect([200, 201]).toContain((await inviteAs('carol', 'a3@example.test', { reports_to: carol })).status);
    expect([200, 201]).toContain((await inviteAs('alice', 'a4@example.test', { reports_to: frank })).status);
    expect(await denied()).toEqual([{ actor_id: carol, data: { key: 'reports_to', reason: 'value_outside_team' } }]);
  });

  test('the value is checked again at accept: a manager who left the inviter\'s team is refused', async () => {
    const { ws, patchAs, inviteAs, denied } = await setup();
    const [{ email }] = await adminSql<{ email: string }>(`select email from identity.users where id = $1`, [SEED.users.bob]);
    const r = await inviteAs('carol', email, { reports_to: dave });
    expect([200, 201]).toContain(r.status);
    const token = (r.body[0].link as string).split('/').pop();
    expect((await patchAs('alice', dave, { reports_to: frank })).status).toBe(200); // dave leaves carol's line
    const accept = await as('bob').post(`/v1/invitations/${token}/accept`);
    expect(accept.status).toBe(403);
    expect(await adminSql(`select 1 from workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.bob])).toHaveLength(0);
    expect((await denied()).map((d) => d.data)).toEqual([{ key: 'reports_to', reason: 'value_outside_team' }]);
  });

  test('accept still works when the inviter\'s team is unchanged', async () => {
    const { ws, inviteAs } = await setup();
    const [{ email }] = await adminSql<{ email: string }>(`select email from identity.users where id = $1`, [SEED.users.bob]);
    const r = await inviteAs('carol', email, { reports_to: dave });
    const token = (r.body[0].link as string).split('/').pop();
    expect((await as('bob').post(`/v1/invitations/${token}/accept`)).status).toBe(200);
    const [m] = await adminSql<{ attributes: Record<string, string> }>(`select attributes from workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.bob]);
    expect(m.attributes).toEqual({ reports_to: dave });
  });

  const bobEmail = async () => (await adminSql<{ email: string }>(`select email from identity.users where id = $1`, [SEED.users.bob]))[0].email;
  const tokenOf = (r: { body: { link: string }[] }) => r.body[0].link.split('/').pop();

  test('a suspended inviter is refused at accept; so is one who lost invite_members', async () => {
    for (const how of ['suspended', 'demoted'] as const) {
      const { ws, inviteAs } = await setup();
      const r = await inviteAs('carol', await bobEmail(), { reports_to: dave });
      const token = tokenOf(r);
      if (how === 'suspended') expect((await as('alice').post(`/v1/workspaces/${ws.id}/members/${carol}/status`).send({ status: 'suspended' })).status).toBe(200);
      else await setRoleKeys(ws.id, 'carol', []);
      const accept = await as('bob').post(`/v1/invitations/${token}/accept`);
      expect([how, accept.status]).toEqual([how, 403]);
      expect(await adminSql(`select 1 from workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.bob])).toHaveLength(0);
    }
  });

  test('an invitation without member attributes still accepts after the inviter is suspended', async () => {
    const { ws, inviteAs } = await setup();
    const token = tokenOf(await inviteAs('carol', await bobEmail(), {}));
    await as('alice').post(`/v1/workspaces/${ws.id}/members/${carol}/status`).send({ status: 'suspended' });
    expect((await as('bob').post(`/v1/invitations/${token}/accept`)).status).toBe(200);
  });

  test('a delegate with no team can change no member attribute', async () => {
    const { ws } = await setup();
    await grantPermissionRole(ws.id, 'frank', 'hr2', ['manage_members']);
    const r = await as('frank').patch(`/v1/workspaces/${ws.id}/members/${erin}`).send({ attributes: { reports_to: frank } });
    expect(r.status).toBe(403);
  });

  test('a team cut short by the id cap fails closed: the member beyond the cap is out of reach', async () => {
    const { patchAs } = await setup();
    const was = derivedLimits.maxIds;
    derivedLimits.maxIds = 1; // carol's team is dave (nearest) then erin
    try {
      expect((await patchAs('carol', erin, { reports_to: carol })).status).toBe(403);
      expect((await patchAs('carol', dave, { reports_to: carol })).status).toBe(200);
    } finally {
      derivedLimits.maxIds = was;
    }
  });

  test('every member attribute is held to the rule, not only reports_to', async () => {
    const { ws } = await setup();
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/attributes/mentor`).send({ label: 'mentor', position: 1, type: 'member', options: null })).status).toBe(200);
    const mentor = (user: string, v: string) => as('carol').patch(`/v1/workspaces/${ws.id}/members/${user}`).send({ attributes: { mentor: v } });
    expect((await mentor(frank, carol)).status).toBe(403); // frank is outside the line
    expect((await mentor(dave, frank)).status).toBe(403); // value outside the line
    // the line is per attribute: nobody has carol as `mentor`, so her mentor team is empty and even dave is out of reach
    expect((await mentor(dave, carol)).status).toBe(403);
  });

  test('a delegate cannot point a member at someone below them (a loop)', async () => {
    const { patchAs, denied } = await setup();
    const r = await patchAs('carol', dave, { reports_to: erin }); // erin reports to dave
    expect(r.status).toBe(403);
    expect((await denied()).map((d) => d.data)).toEqual([{ key: 'reports_to', reason: 'value_in_subtree' }]);
    expect((await patchAs('alice', dave, { reports_to: erin })).status).toBe(200); // an admin is not held to it
  });

  test('a refusal also writes the generic denied.member.update row', async () => {
    const { patchAs, denied } = await setup();
    await patchAs('carol', frank, { reports_to: carol });
    expect(await denied('denied.member.update')).toEqual([{ actor_id: carol, data: { code: 'forbidden' } }]);
  });
});
