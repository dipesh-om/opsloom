import { randomUUID } from 'node:crypto';
import type { RoleDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import {
  addRole,
  dropCreatedWorkspaces,
  grantPermissionRole,
  makeRunningRunRaw,
  makeWorkflowFixture,
  makeWorkspace,
  roleKeysOf,
  setRoleKeys,
  setTableGrantRaw,
} from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { newColumnPhysicalName } from '../support/physical';

describe('[tenancy] roles', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('an access manager lists the roles in position order; a plain member gets missing_permission; a foreign caller gets not_found', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await addRole(ws.id, 'clerk', ['export_data']);
    expect((await as('carol').get(`/v1/workspaces/${ws.id}/roles`)).body.code).toBe('missing_permission');
    const r = await as('alice').get(`/v1/workspaces/${ws.id}/roles`);
    expect(r.status).toBe(200);
    expect(r.body.map((x: RoleDTO) => x.key)).toEqual(['owner', 'admin', 'member', 'clerk']);
    expect(r.body[3]).toEqual({ key: 'clerk', name: 'clerk', description: null, permissions: ['export_data'], isSystem: false, memberScope: null, position: expect.any(Number) });
    expect((await as('zed').get(`/v1/workspaces/${ws.id}/roles`)).body.code).toBe('not_found');
  });

  test('system roles cannot be deleted; owner/admin cannot be edited; member permissions editable', async () => {
    const ws = await makeWorkspace('alice');
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/member`)).body.code).toBe('system_role');
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/roles/admin`).send({ name: 'A', permissions: [] })).body.code).toBe('system_role');
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/roles/member`).send({ name: 'Renamed', permissions: ['export_data'] })).body).toMatchObject({
      key: 'member',
      name: 'Member',
      permissions: ['export_data'],
      isSystem: true,
    });
  });

  test('unknown permission, invalid key', async () => {
    const ws = await makeWorkspace('alice');
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/roles/clerk`).send({ name: 'C', permissions: ['fly'] })).body.code).toBe('unknown_permission');
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/roles/X`).send({ name: 'C', permissions: [] })).body.code).toBe('invalid_key');
  });

  test('custom role upsert: created at max position + 1, permissions de-duplicated in catalog order, edited in place, audited', async () => {
    const ws = await makeWorkspace('alice');
    const [{ max }] = await adminSql<{ max: number }>(`select max(position) as max from workspace_roles where workspace_id=$1`, [ws.id]);
    const r = await as('alice')
      .put(`/v1/workspaces/${ws.id}/roles/clerk`)
      .send({ name: 'Clerk', description: 'Front desk', permissions: ['view_audit', 'export_data', 'manage_members', 'view_audit'] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      key: 'clerk',
      name: 'Clerk',
      description: 'Front desk',
      permissions: ['manage_members', 'view_audit', 'export_data'],
      isSystem: false,
      memberScope: null,
      position: max + 1,
    });
    const r2 = await as('alice').put(`/v1/workspaces/${ws.id}/roles/clerk`).send({ name: 'Desk clerk', permissions: [] });
    expect(r2.body).toEqual({ key: 'clerk', name: 'Desk clerk', description: null, permissions: [], isSystem: false, memberScope: null, position: max + 1 });
    expect(await adminSql(`select action, target_type, target_id, data from audit_log where workspace_id=$1 and action='role.upsert' order by created_at, id`, [ws.id])).toEqual([
      { action: 'role.upsert', target_type: 'role', target_id: 'clerk', data: { name: 'Clerk', permissions: ['manage_members', 'view_audit', 'export_data'], created: true } },
      { action: 'role.upsert', target_type: 'role', target_id: 'clerk', data: { name: 'Desk clerk', permissions: [], created: false } },
    ]);
  });

  test('roles need manage_roles to change', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    expect((await as('carol').put(`/v1/workspaces/${ws.id}/roles/clerk`).send({ name: 'C', permissions: [] })).body.code).toBe('missing_permission');
    expect((await as('carol').delete(`/v1/workspaces/${ws.id}/roles/clerk`)).body.code).toBe('missing_permission');
  });

  test('rule 2: a non-admin role manager cannot create, widen (incl. their own role) or delete roles beyond their permissions', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'rm', ['manage_roles', 'manage_access']);
    expect(
      (await as('carol').put(`/v1/workspaces/${ws.id}/roles/rm`).send({ name: 'rm', permissions: ['manage_roles', 'manage_access', 'manage_members'] })).body.code,
    ).toBe('not_grantable');
    await addRole(ws.id, 'hr', ['manage_members']);
    expect((await as('carol').delete(`/v1/workspaces/${ws.id}/roles/hr`)).body.code).toBe('not_grantable');
    expect(await adminSql(`select action from audit_log where workspace_id=$1 and action like 'denied.role.%'`, [ws.id])).toHaveLength(2);
    // within her permissions she can create, and narrowing a role that holds more than she does is still refused
    expect((await as('carol').put(`/v1/workspaces/${ws.id}/roles/helper`).send({ name: 'Helper', permissions: ['manage_access'] })).status).toBe(200);
    expect((await as('carol').put(`/v1/workspaces/${ws.id}/roles/hr`).send({ name: 'hr', permissions: [] })).body.code).toBe('not_grantable');
    expect((await adminSql<{ permissions: string[] }>(`select permissions from workspace_roles where workspace_id=$1 and key='rm'`, [ws.id]))[0].permissions).toEqual([
      'manage_roles',
      'manage_access',
    ]);
  });

  test('delete refused while the key can still fire a transition (published version or running run)', async () => {
    const ws = await makeWorkspace('alice');
    await addRole(ws.id, 'approver', []);
    await makeWorkflowFixture(ws.id, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['approver'] }] });
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`)).body.code).toBe('role_in_use');
  });

  test('delete refused while a draft version with a running run lets the key fire', async () => {
    const ws = await makeWorkspace('alice');
    await addRole(ws.id, 'approver', []);
    const wf = await makeWorkflowFixture(ws.id, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['approver'] }] });
    await makeRunningRunRaw(ws.id, wf);
    const r = await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('role_in_use');
    expect(await adminSql(`select 1 from workspace_roles where workspace_id=$1 and key='approver'`, [ws.id])).toHaveLength(1);
  });

  describe('a deleted role leaves escalation, timer and failure-policy lists (Q3)', () => {
    type Where = 'escalation' | 'timer' | 'precheck' | 'emitter_failure' | 'notify_emitter' | 'assignee' | 'assignee_empty';
    const WHERE: Where[] = ['escalation', 'timer', 'precheck', 'emitter_failure', 'notify_emitter', 'assignee', 'assignee_empty'];
    const firstState = `(select id from states where workspace_id = $1 and version_id = $2 order by id limit 1)`;
    // one version holding the role in the place `where` names, next to a role that stays; `status` is set last (the lock trigger)
    const fixture = async (ws: string, where: Where, status: 'draft' | 'published' | 'archived') => {
      const wf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['owner'] }] });
      const v = wf.versionId;
      if (where === 'escalation') await adminSql(`update transitions set escalation_roles = '{approver,keep}' where workspace_id = $1 and version_id = $2`, [ws, v]);
      if (where === 'timer') await adminSql(`insert into state_timers (workspace_id, version_id, state_id, key, after_minutes, action, roles) values ($1, $2, $3, 'nudge', 60, 'notify', '{approver,keep}')`, [ws, v, wf.states.draft]);
      if (where === 'precheck') await adminSql(`update transitions set on_precheck_failure = '{"notify":["approver","keep"],"fireTransition":"go"}'::jsonb where workspace_id = $1 and version_id = $2`, [ws, v]);
      if (where === 'emitter_failure') await adminSql(`insert into emitters (workspace_id, version_id, emit_on, target, on_failure) values ($1, $2, 'transition', 'event', '{"notify":["approver","keep"]}'::jsonb)`, [ws, v]);
      if (where === 'notify_emitter') await adminSql(`insert into emitters (workspace_id, version_id, emit_on, target, config) values ($1, $2, 'transition', 'notify', '{"to":{"kind":"role","value":"approver"},"title":"t"}'::jsonb)`, [ws, v]);
      if (where === 'assignee') await adminSql(`update states set assignee_rule = '{"kind":"role","roleKey":"approver","onEmpty":{"kind":"unassigned"}}'::jsonb where id = ${firstState}`, [ws, v]);
      if (where === 'assignee_empty') await adminSql(`update states set assignee_rule = '{"kind":"role","roleKey":"keep","onEmpty":{"kind":"role","roleKey":"approver"}}'::jsonb where id = ${firstState}`, [ws, v]);
      if (status === 'archived') await adminSql(`update workflow_versions set status = 'archived', published_at = now() where workspace_id = $1 and id = $2`, [ws, v]);
      if (status === 'published') {
        await adminSql(`update workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, v]);
        await adminSql(`update workflows set published_version_id = $2 where id = $1`, [wf.id, v]);
      }
      return wf;
    };
    const refs = async (ws: string, v: string, where: Where): Promise<unknown> => {
      const one = async (sql: string) => (await adminSql<{ v: unknown }>(sql, [ws, v]))[0]?.v;
      if (where === 'escalation') return one(`select escalation_roles as v from transitions where workspace_id = $1 and version_id = $2`);
      if (where === 'timer') return one(`select roles as v from state_timers where workspace_id = $1 and version_id = $2`);
      if (where === 'precheck') return one(`select on_precheck_failure as v from transitions where workspace_id = $1 and version_id = $2`);
      if (where === 'emitter_failure') return one(`select on_failure as v from emitters where workspace_id = $1 and version_id = $2`);
      if (where === 'assignee' || where === 'assignee_empty') return one(`select assignee_rule as v from states where id = ${firstState}`);
      return one(`select config as v from emitters where workspace_id = $1 and version_id = $2`);
    };

    test.each(WHERE)('%s: a published version that names the role blocks the delete (role_in_use), nothing is changed', async (where) => {
      const ws = await makeWorkspace('alice');
      await addRole(ws.id, 'approver', []);
      await addRole(ws.id, 'keep', []);
      const wf = await fixture(ws.id, where, 'published');
      const before = await refs(ws.id, wf.versionId, where);
      const r = await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('role_in_use');
      expect(await adminSql(`select 1 from workspace_roles where workspace_id=$1 and key='approver'`, [ws.id])).toHaveLength(1);
      expect(await refs(ws.id, wf.versionId, where)).toEqual(before);
    });

    test.each(WHERE)('%s: a draft that names the role is stripped of it, the other role stays, the delete succeeds and is audited', async (where) => {
      const ws = await makeWorkspace('alice');
      await addRole(ws.id, 'approver', []);
      await addRole(ws.id, 'keep', []);
      const wf = await fixture(ws.id, where, 'draft');
      const r = await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`);
      expect(r.status).toBe(204);
      const after = await refs(ws.id, wf.versionId, where);
      if (where === 'escalation' || where === 'timer') expect(after).toEqual(['keep']);
      if (where === 'precheck') expect(after).toEqual({ notify: ['keep'], fireTransition: 'go' });
      if (where === 'emitter_failure') expect(after).toEqual({ notify: ['keep'] });
      // the notify emitter's recipient cannot be a smaller list: its `to` goes, so validate asks for a new one
      if (where === 'notify_emitter') expect(after).toEqual({ title: 't' });
      // a rule whose role is gone is dropped; a fallback role that is gone becomes 'unassigned'
      if (where === 'assignee') expect(after).toBeNull();
      if (where === 'assignee_empty') expect(after).toEqual({ kind: 'role', roleKey: 'keep', onEmpty: { kind: 'unassigned' } });
      const audit = await adminSql<{ data: { stripped?: Record<string, number> } }>(`select data from audit_log where workspace_id=$1 and action='role.delete'`, [ws.id]);
      expect(audit).toHaveLength(1);
      const kind = { escalation: 'escalation', timer: 'timer', precheck: 'precheck', emitter_failure: 'emitter_failure', notify_emitter: 'notify_to', assignee: 'assignee', assignee_empty: 'assignee_empty' }[where];
      expect(audit[0]!.data.stripped).toEqual({ [kind]: 1 });
    });

    test.each(WHERE)('%s: an archived version (locked, no run) is left as it is and does not stop the delete', async (where) => {
      const ws = await makeWorkspace('alice');
      await addRole(ws.id, 'approver', []);
      await addRole(ws.id, 'keep', []);
      const wf = await fixture(ws.id, where, 'archived');
      const before = await refs(ws.id, wf.versionId, where);
      expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`)).status).toBe(204);
      expect(await refs(ws.id, wf.versionId, where)).toEqual(before);
    });

    test.each(WHERE)('%s: an archived or draft version with a running run blocks the delete', async (where) => {
      const ws = await makeWorkspace('alice');
      await addRole(ws.id, 'approver', []);
      await addRole(ws.id, 'keep', []);
      for (const status of ['archived', 'draft'] as const) {
        const wf = await fixture(ws.id, where, status);
        await makeRunningRunRaw(ws.id, wf);
        const before = await refs(ws.id, wf.versionId, where);
        const r = await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`);
        expect([status, r.status, r.body.code]).toEqual([status, 409, 'role_in_use']);
        expect(r.body.message).toContain('v1');
        expect(await refs(ws.id, wf.versionId, where)).toEqual(before);
        await adminSql(`update workflow_runs set status = 'completed' where workspace_id = $1 and version_id = $2`, [ws.id, wf.versionId]);
      }
    });

    test('the same key in another workspace is untouched, and a policy with a malformed notify does not break the delete', async () => {
      const ws = await makeWorkspace('alice');
      const other = await makeWorkspace('bob');
      await addRole(ws.id, 'approver', []);
      await addRole(other.id, 'approver', []);
      const mine = await fixture(ws.id, 'precheck', 'draft');
      const theirs = await fixture(other.id, 'precheck', 'draft');
      await adminSql(`update transitions set on_precheck_failure = '{"notify":"approver","fireTransition":"go"}'::jsonb where workspace_id = $1 and version_id = $2`, [ws.id, mine.versionId]);
      expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`)).status).toBe(204);
      expect(await refs(ws.id, mine.versionId, 'precheck')).toEqual({ notify: 'approver', fireTransition: 'go' });
      expect(await refs(other.id, theirs.versionId, 'precheck')).toEqual({ notify: ['approver', 'keep'], fireTransition: 'go' });
    });

    test('report grants and k-anonymity overrides of the role are deleted with it', async () => {
      const ws = await makeWorkspace('alice');
      await addRole(ws.id, 'approver', []);
      const [rep] = await adminSql<{ id: string }>(`insert into public.reports (workspace_id, key, name, definition) values ($1, 'q_1', 'q', '{}'::jsonb) returning id`, [ws.id]);
      await adminSql(`insert into public.report_access (workspace_id, report_id, role_key, actions) values ($1, $2, 'approver', '{view}')`, [ws.id, rep!.id]);
      await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values ($1, $2, 'total', 'approver', 5, (select owner_id from public.workspaces where id = $1))`, [ws.id, rep!.id]);
      expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`)).status).toBe(204);
      expect(await adminSql(`select 1 from report_access where workspace_id = $1 and role_key = 'approver'`, [ws.id])).toHaveLength(0);
      expect(await adminSql(`select 1 from report_measure_overrides where workspace_id = $1 and role_key = 'approver'`, [ws.id])).toHaveLength(0);
    });

    test('a list that only held the role is emptied (policy without notify, null policy) and other versions of other roles are untouched', async () => {
      const ws = await makeWorkspace('alice');
      await addRole(ws.id, 'approver', []);
      await addRole(ws.id, 'keep', []);
      const a = await makeWorkflowFixture(ws.id, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['owner'] }] });
      const b = await makeWorkflowFixture(ws.id, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['owner'] }] });
      await adminSql(`update transitions set on_precheck_failure = '{"notify":["approver"],"fireTransition":"go"}'::jsonb, escalation_roles = '{approver}' where workspace_id = $1 and version_id = $2`, [ws.id, a.versionId]);
      await adminSql(`insert into emitters (workspace_id, version_id, emit_on, target, on_failure) values ($1, $2, 'transition', 'event', '{"notify":["approver"]}'::jsonb)`, [ws.id, a.versionId]);
      await adminSql(`update transitions set on_precheck_failure = '{"notify":["keep"]}'::jsonb, escalation_roles = '{keep}' where workspace_id = $1 and version_id = $2`, [ws.id, b.versionId]);
      expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/approver`)).status).toBe(204);
      expect(await refs(ws.id, a.versionId, 'precheck')).toEqual({ fireTransition: 'go' });
      expect(await refs(ws.id, a.versionId, 'escalation')).toEqual([]);
      expect(await refs(ws.id, a.versionId, 'emitter_failure')).toBeNull();
      expect(await refs(ws.id, b.versionId, 'precheck')).toEqual({ notify: ['keep'] });
      expect(await refs(ws.id, b.versionId, 'escalation')).toEqual(['keep']);
    });
  });

  test('delete clean-up: members, pending invitations, default roles, draft transitions, grants', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await addRole(ws.id, 'temp', []);
    await addRole(ws.id, 'keep', []);
    await setRoleKeys(ws.id, 'carol', ['temp']);
    await adminSql(`update workspaces set default_role_keys='{temp}' where id=$1`, [ws.id]);
    await adminSql(
      `insert into workspace_invitations (workspace_id, email, role, role_keys, token_hash, invited_by, expires_at)
       values ($1, 'x@example.com', 'member', '{temp,keep}', 'h1', $2, now() + interval '7 days'),
              ($1, 'y@example.com', 'member', '{temp}', 'h2', $2, now() + interval '7 days')`,
      [ws.id, SEED.users.alice],
    );
    await adminSql(`update workspace_invitations set accepted_at = now() where workspace_id=$1 and email='y@example.com'`, [ws.id]);
    const wf = await makeWorkflowFixture(ws.id, {
      status: 'draft',
      transitions: [
        { key: 't', allowedRoles: ['temp'] },
        { key: 'u', allowedRoles: ['temp', 'keep'] },
      ],
    });
    const grant = await setTableGrantRaw(ws.id, 'temp');
    await adminSql(`insert into module_access (workspace_id, module_id, role_key, actions) values ($1, $2, 'temp', '{view}')`, [ws.id, grant.moduleId]);
    const [col] = await adminSql<{ id: string }>(
      `insert into data_columns (workspace_id, table_id, key, label, type, physical_name) values ($1, $2, 'c', 'C', 'text', $3) returning id`,
      [ws.id, grant.tableId, newColumnPhysicalName('c')],
    );
    await adminSql(`insert into column_access (workspace_id, table_id, column_id, role_key, level) values ($1, $2, $3, 'temp', 'hidden')`, [ws.id, grant.tableId, col.id]);
    await adminSql(`insert into workflow_access (workspace_id, workflow_id, role_key, can_start) values ($1, $2, 'temp', true)`, [ws.id, wf.id]);
    const del = await as('alice').delete(`/v1/workspaces/${ws.id}/roles/temp`);
    expect(del.status).toBe(204);
    expect(await roleKeysOf(ws.id, 'carol')).toEqual([]);
    expect(await adminSql(`select default_role_keys from workspaces where id=$1`, [ws.id])).toEqual([{ default_role_keys: [] }]);
    expect(await adminSql(`select email, role_keys from workspace_invitations where workspace_id=$1 order by email`, [ws.id])).toEqual([
      { email: 'x@example.com', role_keys: ['keep'] },
      { email: 'y@example.com', role_keys: ['temp'] }, // accepted: history is left alone
    ]);
    expect(await adminSql(`select allowed_roles from transitions where workspace_id=$1 and key='t'`, [ws.id])).toEqual([{ allowed_roles: ['owner', 'admin'] }]);
    expect(await adminSql(`select allowed_roles from transitions where workspace_id=$1 and key='u'`, [ws.id])).toEqual([{ allowed_roles: ['keep'] }]);
    expect(await adminSql(`select 1 from table_access where workspace_id=$1 and role_key='temp'`, [ws.id])).toHaveLength(0);
    expect(await adminSql(`select 1 from module_access where workspace_id=$1 and role_key='temp'`, [ws.id])).toHaveLength(0);
    expect(await adminSql(`select 1 from column_access where workspace_id=$1 and role_key='temp'`, [ws.id])).toHaveLength(0);
    expect(await adminSql(`select 1 from workflow_access where workspace_id=$1 and role_key='temp'`, [ws.id])).toHaveLength(0);
    expect(await adminSql(`select 1 from workspace_roles where workspace_id=$1 and key='temp'`, [ws.id])).toHaveLength(0);
    expect(await adminSql(`select target_id, data from audit_log where workspace_id=$1 and action='role.delete'`, [ws.id])).toEqual([
      { target_id: 'temp', data: { name: 'temp' } },
    ]);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/roles/temp`)).body.code).toBe('not_found');
  });
});
