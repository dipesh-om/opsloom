import { randomUUID } from 'node:crypto';
import { type MemberDTO, WorkspaceDTOSchema } from '@wb/types';
import { sql } from 'kysely';
import type { PoolClient } from 'pg';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { TablesService } from '../../src/modules/tables/tables.service';
import { MembersService } from '../../src/modules/workspace/members.service';
import { WorkspacesService } from '../../src/modules/workspace/workspaces.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import {
  addRole,
  dataSchemaOf,
  dropCreatedWorkspaces,
  grantPermissionRole,
  makeWorkspace,
  roleKeysOf,
  roleOf,
  setRoleKeys,
  suspend,
  trackWorkspace,
} from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('[tenancy] workspaces', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  afterEach(() => jest.restoreAllMocks());

  test('any signed-in user creates a workspace: owner membership, 3 system roles, quotas, data schema', async () => {
    const r = await as('carol').post('/v1/workspaces').send({ name: 'Acme' });
    if (r.body?.id) await trackWorkspace(r.body.id);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: 'Acme', slug: 'acme-2', ownerId: SEED.users.carol, maxInvokeDepth: 10 });
    const ws: string = r.body.id;
    expect(await adminSql(`select key, is_system from workspace_roles where workspace_id=$1 order by position`, [ws])).toEqual([
      { key: 'owner', is_system: true },
      { key: 'admin', is_system: true },
      { key: 'member', is_system: true },
    ]);
    // same names/descriptions as the seed's system roles; member holds nothing by default
    expect(await adminSql(`select key, name, description, permissions, position from workspace_roles where workspace_id=$1 except
                           select key, name, description, permissions, position from workspace_roles where workspace_id=$2`, [ws, SEED.ws.acme])).toEqual([]);
    expect(await adminSql(`select role, status from workspace_members where workspace_id=$1`, [ws])).toEqual([{ role: 'owner', status: 'active' }]);
    expect(await adminSql(`select rows_per_day from workspace_quotas where workspace_id=$1`, [ws])).toEqual([{ rows_per_day: 100000 }]);
    expect(await adminSql(`select nspowner::regrole::text as owner from pg_namespace where nspname=$1`, [dataSchemaOf(ws)])).toEqual([{ owner: 'wb_ddl' }]);
    expect(await adminSql(`select has_schema_privilege('wb_app', $1, 'usage') as app, has_schema_privilege('authenticated', $1, 'usage') as client`, [dataSchemaOf(ws)]))
      .toEqual([{ app: true, client: false }]);
    // the new workspace is listed for its owner
    expect((await as('carol').get('/v1/workspaces')).body.map((w: { id: string }) => w.id)).toContain(ws);
  });

  test('a name that slugifies to a UUID shape gets a non-UUID slug', async () => {
    const r = await as('carol').post('/v1/workspaces').send({ name: '0190f2a4-1b2c-7d3e-8f40-a1b2c3d4e5f6' });
    if (r.body?.id) await trackWorkspace(r.body.id);
    expect(r.status).toBe(201);
    expect(r.body.slug).not.toMatch(UUID_SHAPE);
    expect((await as('carol').get(`/v1/workspaces/${r.body.slug}/me`)).body.workspaceId).toBe(r.body.id);
  });

  test('create validates the name', async () => {
    expect((await as('carol').post('/v1/workspaces').send({ name: ' ' })).body.code).toBe('validation_failed');
    expect((await as('carol').post('/v1/workspaces').send({ name: 'x'.repeat(81) })).body.code).toBe('validation_failed');
    expect((await as('carol').post('/v1/workspaces').send({ name: 'Ok', slug: 'ok' })).body.code).toBe('validation_failed');
  });

  test('the schema step (A\'s TablesService) switches back to wb_app inside the transaction', async () => {
    const svc = t.app.get(TablesService);
    const real = svc.createWorkspaceSchema.bind(svc);
    const seen: { usr: string; role: string }[] = [];
    jest.spyOn(svc, 'createWorkspaceSchema').mockImplementation(async (tx, ws) => {
      await real(tx, ws);
      seen.push((await sql<{ usr: string; role: string }>`select current_user::text as usr, current_setting('role') as role`.execute(tx)).rows[0]);
    });
    const r = await as('carol').post('/v1/workspaces').send({ name: 'Role Restore' });
    if (r.body?.id) await trackWorkspace(r.body.id);
    expect(r.status).toBe(201);
    expect(seen).toEqual([{ usr: 'wb_app', role: 'wb_app' }]);
  });

  test('create is atomic: a schema failure leaves no workspace row', async () => {
    jest.spyOn(t.app.get(TablesService), 'createWorkspaceSchema').mockRejectedValueOnce(new Error('ddl'));
    const r = await as('carol').post('/v1/workspaces').send({ name: 'Atomic' });
    expect(r.status).toBe(500);
    expect(await adminSql(`select 1 from workspaces where name='Atomic'`)).toHaveLength(0);
  });

  test('PATCH changes only allowed fields, audits workspace.update with changed fields', async () => {
    const ws = await makeWorkspace('alice');
    const r = await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ name: 'Renamed', allowedEmailDomains: ['@Acme.TEST', 'acme.test'], settings: { timezone: 'Asia/Kolkata' } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: 'Renamed', allowedEmailDomains: ['acme.test'], settings: { timezone: 'Asia/Kolkata' } });
    const rows = await adminSql<{ data: Record<string, unknown>; target_id: string }>(
      `select data, target_id from audit_log where workspace_id=$1 and action='workspace.update'`, [ws.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ changed: ['name', 'allowedEmailDomains', 'settings'] });
    expect(rows[0].target_id).toBe(ws.id);
  });

  test('PATCH settings is a shallow merge: keys not sent are kept', async () => {
    const ws = await makeWorkspace('alice');
    await adminSql(`update workspaces set settings='{"demoSeed":"complete","timezone":"UTC"}' where id=$1`, [ws.id]);
    const r = await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ settings: { timezone: 'Europe/Berlin' } });
    expect(r.body.settings).toEqual({ demoSeed: 'complete', timezone: 'Europe/Berlin' });
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ settings: { timezone: 'UTC' } })).body.settings.timezone).toBe('UTC');
  });

  test('PATCH rejects unknown fields, bad timezone, slug taken, depth out of range', async () => {
    const ws = await makeWorkspace('alice');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ ownerId: SEED.users.bob })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ settings: { timezone: 'Mars/Base' } })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ slug: 'acme' })).body.code).toBe('slug_taken');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ maxInvokeDepth: 51 })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ maxInvokeDepth: 0 })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ slug: 'Bad Slug' })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ slug: '0190f2a4-1b2c-7d3e-8f40-a1b2c3d4e5f6' })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ allowedEmailDomains: ['not a domain'] })).body.code).toBe('validation_failed');
    // a free slug is accepted and resolves
    const slug = `renamed-${ws.id.slice(-12)}`;
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ slug, maxInvokeDepth: 50 })).body).toMatchObject({ slug, maxInvokeDepth: 50 });
    expect((await as('alice').get(`/v1/workspaces/${slug}/me`)).body.workspaceId).toBe(ws.id);
  });

  test('PATCH needs manage_workspace; a refusal is audited denied.workspace.update', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    const r = await as('carol').patch(`/v1/workspaces/${ws.id}`).send({ name: 'Nope' });
    expect(r.body.code).toBe('missing_permission');
    expect(await adminSql(`select data from audit_log where workspace_id=$1 and action='denied.workspace.update'`, [ws.id])).toEqual([{ data: { code: 'missing_permission' } }]);
    expect((await as('zed').patch(`/v1/workspaces/${ws.id}`).send({ name: 'Nope' })).body.code).toBe('not_found');
  });

  test('defaultRoleKeys go through the anti-escalation check (rule 1) and refuse system keys (rule 3)', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'wsmgr', ['manage_workspace']);
    await addRole(ws.id, 'hr', ['manage_members']);
    await addRole(ws.id, 'viewer', []);
    expect((await as('carol').patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: ['hr'] })).body.code).toBe('not_grantable');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: ['admin'] })).body.code).toBe('not_grantable');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: ['ghost'] })).body.code).toBe('unknown_role');
    // the owner may add hr; carol may then keep it (only newly added keys are checked) and add a grantable one
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: ['hr'] })).body.defaultRoleKeys).toEqual(['hr']);
    expect((await as('carol').patch(`/v1/workspaces/${ws.id}`).send({ defaultRoleKeys: ['hr', 'viewer'] })).body.defaultRoleKeys).toEqual(['hr', 'viewer']);
  });

  test('transfer ownership: owner only, target active member, old owner becomes admin, audited', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin', carol: 'member' });
    expect((await as('bob').post(`/v1/workspaces/${ws.id}/transfer-ownership`).send({ userId: SEED.users.carol })).body.code).toBe('forbidden');
    expect(await adminSql(`select data from audit_log where workspace_id=$1 and action='denied.workspace.transfer'`, [ws.id])).toEqual([{ data: { code: 'forbidden' } }]);
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/transfer-ownership`).send({ userId: SEED.users.alice })).body.code).toBe('validation_failed');
    await suspend(ws.id, 'carol');
    const suspended = await as('alice').post(`/v1/workspaces/${ws.id}/transfer-ownership`).send({ userId: SEED.users.carol });
    expect(suspended.body).toMatchObject({ code: 'not_active_member', details: { userIds: [SEED.users.carol] } });
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/transfer-ownership`).send({ userId: SEED.users.zed })).body.code).toBe('not_active_member');
    const r = await as('alice').post(`/v1/workspaces/${ws.id}/transfer-ownership`).send({ userId: SEED.users.bob });
    expect(r.status).toBe(200);
    expect(r.body.ownerId).toBe(SEED.users.bob);
    expect(await roleOf(ws.id, 'alice')).toBe('admin');
    expect(await roleOf(ws.id, 'bob')).toBe('owner');
    expect(await adminSql(`select owner_id from workspaces where id=$1`, [ws.id])).toEqual([{ owner_id: SEED.users.bob }]);
    expect((await adminSql(`select data from audit_log where workspace_id=$1 and action='workspace.transfer'`, [ws.id]))[0].data).toEqual({ from: SEED.users.alice, to: SEED.users.bob });
    // alice is no longer the owner
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/transfer-ownership`).send({ userId: SEED.users.alice })).body.code).toBe('forbidden');
  });

  test('transfer to a member suspended before the request: not_active_member, old owner still owner', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    await suspend(ws.id, 'bob');
    const r = await as('alice').post(`/v1/workspaces/${ws.id}/transfer-ownership`).send({ userId: SEED.users.bob });
    expect(r.body).toMatchObject({ code: 'not_active_member', details: { userIds: [SEED.users.bob] } });
    expect(await roleOf(ws.id, 'alice')).toBe('owner');
    expect(await roleOf(ws.id, 'bob')).toBe('admin');
  });

  test('transfer ownership races a concurrent suspension of the target: the target row is locked and rechecked, never a suspended owner', async () => {
    // Deterministic interleaving, at the service level (an HTTP-level race is far too dependent on incidental
    // per-request overhead — JWT verification, guards — to reliably land in the gap). An admin connection takes
    // `for update` on the target's membership row and holds it open; `transferOwnership` is called directly and let
    // run until *some* statement of its transaction blocks on that row (found by polling `pg_locks` — true whichever
    // statement ends up doing the blocking, so this works both before and after the fix: unfixed, it's the later,
    // unconditional `update … role='owner'`; fixed, it's the target read itself, now `for update`). Only then is the
    // target suspended and the lock released, simulating "members …/status" landing in the gap the finding
    // describes. Unfixed, the blocked update resumes and blindly makes the now-suspended member the owner; fixed,
    // the blocked (and now rechecked) read sees 'suspended' and refuses.
    // A blocked row-level write shows up in `pg_locks` as the *other* session waiting (ungranted) on a
    // `transactionid` lock (Postgres's way of saying "waiting for the transaction holding this row's lock to
    // finish") — not as a lock on the table's own relation, which is why this doesn't filter by relation.
    const waitForAnyBlockedLock = async (client: PoolClient, timeoutMs = 5000): Promise<void> => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const { rows } = await client.query(`select 1 from pg_locks where pid <> pg_backend_pid() and not granted`);
        if (rows.length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const all = await client.query(`select pid, mode, granted, locktype, relation::regclass::text as rel from pg_locks where pid <> pg_backend_pid()`);
      throw new Error(`timed out waiting for a blocked lock request; pg_locks now: ${JSON.stringify(all.rows)}`);
    };

    const ws = await makeWorkspace('alice', { bob: 'admin' });
    const workspaces = t.app.get(WorkspacesService);
    const ctx: TenantContext = {
      workspaceId: ws.id,
      actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} },
      requestId: `test-${randomUUID()}`,
    };

    const client = await adminClient();
    let committed = false;
    try {
      await client.query('begin');
      await client.query(`select status from workspace_members where workspace_id=$1 and user_id=$2 for update`, [ws.id, SEED.users.bob]);

      const transfer = workspaces.transferOwnership(ctx, SEED.users.bob).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      await waitForAnyBlockedLock(client);
      await client.query(`update workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.bob]);
      await client.query('commit');
      committed = true;

      const result = await transfer;
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toMatchObject({ code: 'not_active_member', details: { userIds: [SEED.users.bob] } });
    } finally {
      if (!committed) await client.query('rollback').catch(() => undefined);
      client.release();
    }
    // the invariant: exactly one owner, and it is never the member the suspension raced against
    const owners = await adminSql<{ user_id: string; status: string }>(`select user_id, status from workspace_members where workspace_id=$1 and role='owner'`, [ws.id]);
    expect(owners).toEqual([{ user_id: SEED.users.alice, status: 'active' }]);
    expect(await roleOf(ws.id, 'bob')).toBe('admin');
    expect(await adminSql(`select status from workspace_members where workspace_id=$1 and user_id=$2`, [ws.id, SEED.users.bob])).toEqual([{ status: 'suspended' }]);
  });
  test('GET quotas needs manage_workspace', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    expect((await as('carol').get(`/v1/workspaces/${ws.id}/quotas`)).body.code).toBe('missing_permission');
    expect((await as('alice').get(`/v1/workspaces/${ws.id}/quotas`)).body).toEqual({ rowsPerDay: 100000, maxSyncs: 50, runsPerHour: 120 });
    expect((await as('zed').get(`/v1/workspaces/${ws.id}/quotas`)).body.code).toBe('not_found');
  });

  test('GET /v1/workspaces/:ws (human decision 2026-09-28): any active member, by id or slug, with settings', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await adminSql(`update workspaces set settings='{"timezone":"Asia/Kolkata","demoSeed":"complete"}' where id=$1`, [ws.id]);
    const slug = (await adminSql<{ slug: string }>(`select slug from workspaces where id=$1`, [ws.id]))[0].slug;

    const byId = await as('carol').get(`/v1/workspaces/${ws.id}`);
    expect(byId.status).toBe(200);
    expect(() => WorkspaceDTOSchema.parse(byId.body)).not.toThrow();
    expect(byId.body).toMatchObject({ id: ws.id, ownerId: SEED.users.alice, settings: { timezone: 'Asia/Kolkata', demoSeed: 'complete' } });

    const bySlug = await as('carol').get(`/v1/workspaces/${slug}`);
    expect(bySlug.status).toBe(200);
    expect(bySlug.body).toEqual(byId.body);

    // foreign or unknown workspace → not_found; suspended member → suspended
    expect((await as('zed').get(`/v1/workspaces/${ws.id}`)).body.code).toBe('not_found');
    await suspend(ws.id, 'carol');
    expect((await as('carol').get(`/v1/workspaces/${ws.id}`)).body.code).toBe('suspended');
  });

  test('GET /v1/workspaces/joinable still resolves to the joinable route, not GET /v1/workspaces/:ws', async () => {
    const r = await as('carol').get('/v1/workspaces/joinable');
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    // JoinableWorkspaceDTO shape ({id, name, slug}), never a full WorkspaceDTO
    for (const w of r.body) expect(w).not.toHaveProperty('ownerId');
  });
});

describe('[tenancy] members and suspension', () => {
  let t: TestApp;
  const activeMemberIds = (ws: string): Promise<string[]> =>
    t.app.get(DbService).withWorker(ws, 'test-active-members', (tx) => t.app.get(MembersService).activeMemberIds(tx, ws));
  const auditRows = (ws: string, action: string) =>
    adminSql<{ actor_id: string; target_type: string; target_id: string; data: Record<string, unknown> }>(
      `select actor_id, target_type, target_id, data from audit_log where workspace_id=$1 and action=$2 order by created_at, id`,
      [ws, action],
    );

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await adminSql(`update profiles set full_name='Carol Menon (City manager)', email='carol@example.com', avatar_url=null where id=$1`, [SEED.users.carol]);
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('list members is open to any member and includes status', async () => {
    const r = await as('carol').get('/v1/workspaces/acme/members');
    expect(r.status).toBe(200);
    // fleet roles (02 §10); attribute values come from the demo seeder
    expect(r.body.find((m: MemberDTO) => m.userId === SEED.users.erin)).toMatchObject({ role: 'member', roleKeys: ['verification_manager'], status: 'active' });
    expect(r.body.find((m: MemberDTO) => m.userId === SEED.users.alice)).toMatchObject({ role: 'owner', email: 'alice@example.com', fullName: 'Alice Chen' });
  });

  test('list shows suspended members to active members; a foreign caller gets not_found', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member' });
    await suspend(ws.id, 'dave');
    const r = await as('carol').get(`/v1/workspaces/${ws.id}/members`);
    expect(r.body.map((m: MemberDTO) => [m.userId, m.status]).sort()).toEqual(
      [
        [SEED.users.alice, 'active'],
        [SEED.users.carol, 'active'],
        [SEED.users.dave, 'suspended'],
      ].sort(),
    );
    expect(r.body.find((m: MemberDTO) => m.userId === SEED.users.dave)).toMatchObject({ email: 'dave@example.com', fullName: 'Dave Kim (Onboarding agent)', avatarUrl: null });
    expect((await as('zed').get(`/v1/workspaces/${ws.id}/members`)).body.code).toBe('not_found');
    expect((await as('zed').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ attributes: {} })).body.code).toBe('not_found');
  });

  test('owner row is protected; role owner refused', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    expect((await as('bob').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.alice}`).send({ roleKeys: [] })).body.code).toBe('owner_protected');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.bob}`).send({ role: 'owner' })).body.code).toBe('owner_role');
    expect((await as('bob').post(`/v1/workspaces/${ws.id}/members/${SEED.users.alice}/status`).send({ status: 'suspended' })).body.code).toBe('owner_protected');
    expect((await as('bob').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.alice}`)).body.code).toBe('owner_protected');
    expect(await roleOf(ws.id, 'alice')).toBe('owner');
  });

  test('PATCH validates the body; unknown target → not_found', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ status: 'suspended' })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ role: 'boss' })).body.code).toBe('validation_failed');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.zed}`).send({ attributes: {} })).body.code).toBe('not_found');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/not-a-uuid`).send({ attributes: {} })).body.code).toBe('not_found');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ roleKeys: ['member'] })).body.code).toBe('not_grantable');
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ roleKeys: ['ghost'] })).body.code).toBe('unknown_role');
  });

  test('PATCH updates role, role keys and typed attributes; audited member.update with the changed fields', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await addRole(ws.id, 'clerk', []);
    await adminSql(`insert into workspace_attributes (workspace_id, key, label, type, options) values ($1, 'region', 'Region', 'select', '[{"value":"south","label":"South"}]')`, [ws.id]);
    const bad = await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ attributes: { region: 'north', ghost: 1 } });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: 'bad_attributes' });
    expect(Object.keys(bad.body.details.errors).sort()).toEqual(['ghost', 'region']);
    const r = await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ roleKeys: ['clerk'], attributes: { region: 'south' } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ userId: SEED.users.carol, role: 'member', roleKeys: ['clerk'], attributes: { region: 'south' }, status: 'active', email: 'carol@example.com' });
    // unchanged fields are not listed; an update that changes nothing writes no entry
    await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ role: 'member', roleKeys: ['clerk'] });
    expect(await auditRows(ws.id, 'member.update')).toEqual([
      { actor_id: SEED.users.alice, target_type: 'member', target_id: SEED.users.carol, data: { changed: ['roleKeys', 'attributes'], addedRoleKeys: ['clerk'], removedRoleKeys: [], grantsUnmask: false, revokesUnmask: false } },
    ]);
  });

  test('rule 4: only the owner makes, changes, suspends or removes admins', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin', carol: 'admin', dave: 'member' });
    expect((await as('bob').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`).send({ role: 'admin' })).body.code).toBe('forbidden');
    expect((await as('bob').post(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}/status`).send({ status: 'suspended' })).body.code).toBe('forbidden');
    expect((await as('bob').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ role: 'member' })).body.code).toBe('forbidden');
    expect((await as('bob').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`)).body.code).toBe('forbidden');
    expect(await auditRows(ws.id, 'denied.member.status')).toEqual([{ actor_id: SEED.users.bob, target_type: 'member', target_id: null, data: { code: 'forbidden' } }]);
    expect((await as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`).send({ role: 'admin' })).status).toBe(200);
    expect(await roleOf(ws.id, 'dave')).toBe('admin');
    // an admin manages members (not admins) and cannot suspend themselves
    await setRoleKeys(ws.id, 'bob', []);
    expect((await as('bob').post(`/v1/workspaces/${ws.id}/members/${SEED.users.bob}/status`).send({ status: 'suspended' })).body.code).toBe('forbidden');
  });

  test('rule 5: a non-admin manage_members holder cannot change their own membership or suspend themselves', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'hr', ['manage_members']);
    expect((await as('carol').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ attributes: {} })).body.code).toBe('self_edit');
    expect((await as('carol').post(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}/status`).send({ status: 'suspended' })).body.code).toBe('self_edit');
    expect(await auditRows(ws.id, 'denied.member.update')).toEqual([{ actor_id: SEED.users.carol, target_type: 'member', target_id: null, data: { code: 'self_edit' } }]);
  });

  test('rule 1: only newly added role keys must be grantable', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member' });
    await grantPermissionRole(ws.id, 'carol', 'hr', ['manage_members']);
    await addRole(ws.id, 'boss', ['manage_roles']);
    await setRoleKeys(ws.id, 'dave', ['boss']);
    expect((await as('carol').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`).send({ roleKeys: ['boss'], attributes: {} })).status).toBe(200);
    expect((await as('carol').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ roleKeys: ['hr', 'boss'] })).body.code).toBe('self_edit');
    await addRole(ws.id, 'boss2', ['manage_roles']);
    expect((await as('carol').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`).send({ roleKeys: ['boss', 'boss2'] })).body.code).toBe('not_grantable');
    expect(await roleKeysOf(ws.id, 'dave')).toEqual(['boss']);
    // removing a key needs nothing; adding one within carol's permissions is fine
    await addRole(ws.id, 'hr2', ['manage_members']);
    expect((await as('carol').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`).send({ roleKeys: ['hr2'] })).body.roleKeys).toEqual(['hr2']);
  });

  test('suspension: every tenant route 403 suspended, RLS hides rows, member keeps its row, cannot be mentioned/assigned', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    const r = await as('alice').post(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}/status`).send({ status: 'suspended' });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('suspended');
    for (const p of [`/v1/workspaces/${ws.id}/me`, `/v1/workspaces/${ws.id}/members`, `/v1/workspaces/${ws.id}/roles`, `/v1/workspaces/${ws.id}/quotas`]) {
      expect((await as('carol').get(p)).body.code).toBe('suspended');
    }
    expect(await adminSql(`select status from workspace_members where workspace_id=$1 and user_id=$2`, [ws.id, SEED.users.carol])).toEqual([{ status: 'suspended' }]);
    expect(await activeMemberIds(ws.id)).not.toContain(SEED.users.carol); // the helper P and D use for mention/assign checks
    expect(await activeMemberIds(ws.id)).toEqual([SEED.users.alice]);
    expect((await as('carol').get('/v1/workspaces')).body.map((w: { id: string }) => w.id)).not.toContain(ws.id);
    // reactivation; both changes audited member.status
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}/status`).send({ status: 'active' })).body.status).toBe('active');
    expect((await as('carol').get(`/v1/workspaces/${ws.id}/me`)).status).toBe(200);
    expect((await auditRows(ws.id, 'member.status')).map((a) => [a.target_id, a.data])).toEqual([
      [SEED.users.carol, { from: 'active', to: 'suspended' }],
      [SEED.users.carol, { from: 'suspended', to: 'active' }],
    ]);
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}/status`).send({ status: 'paused' })).body.code).toBe('validation_failed');
  });

  test('leave: anyone but the owner; removing someone else needs manage_members; audited member.remove', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member', erin: 'member' });
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.alice}`)).body.code).toBe('owner_protected');
    expect((await as('carol').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`)).body.code).toBe('missing_permission');
    expect((await auditRows(ws.id, 'denied.member.remove')).map((a) => [a.actor_id, a.data.code])).toEqual([
      [SEED.users.alice, 'owner_protected'],
      [SEED.users.carol, 'missing_permission'],
    ]);
    expect((await as('carol').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`)).status).toBe(204);
    expect(await roleOf(ws.id, 'carol')).toBeUndefined();
    expect((await as('carol').get(`/v1/workspaces/${ws.id}/me`)).body.code).toBe('not_found');
    const del = await as('alice').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`);
    expect(del.status).toBe(204);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`)).body.code).toBe('not_found');
    // a suspended member can't leave through the API (TenantGuard answers suspended)
    await suspend(ws.id, 'erin');
    expect((await as('erin').delete(`/v1/workspaces/${ws.id}/members/${SEED.users.erin}`)).body.code).toBe('suspended');
    expect((await auditRows(ws.id, 'member.remove')).map((a) => [a.actor_id, a.target_id, a.data])).toEqual([
      [SEED.users.carol, SEED.users.carol, { self: true }],
      [SEED.users.alice, SEED.users.dave, { self: false }],
    ]);
  });

  test('domain join: confirmed domain only, member + default roles, suspended cannot rejoin', async () => {
    const ws = await makeWorkspace('zed');
    await adminSql(`update workspaces set allowed_email_domains='{example.com}', default_role_keys='{clerk}' where id=$1`, [ws.id]);
    await addRole(ws.id, 'clerk', []);
    expect((await as('carol').get('/v1/workspaces/joinable')).body.map((w: { id: string }) => w.id)).toContain(ws.id);
    const joined = await as('carol').post(`/v1/workspaces/${ws.id}/join`);
    expect(joined.status).toBe(200);
    expect(joined.body).toMatchObject({ userId: SEED.users.carol, role: 'member', roleKeys: ['clerk'], status: 'active' });
    expect(await auditRows(ws.id, 'member.join')).toEqual([{ actor_id: SEED.users.carol, target_type: 'member', target_id: SEED.users.carol, data: { via: 'email_domain', roleKeys: expect.any(Array), grantsUnmask: false } }]);
    // joined workspaces are no longer joinable; joining again returns the existing row
    expect((await as('carol').get('/v1/workspaces/joinable')).body.map((w: { id: string }) => w.id)).not.toContain(ws.id);
    expect((await as('carol').post(`/v1/workspaces/${ws.id}/join`)).body).toMatchObject({ userId: SEED.users.carol, roleKeys: ['clerk'] });
    expect(await auditRows(ws.id, 'member.join')).toHaveLength(1);
    await suspend(ws.id, 'carol');
    expect((await as('carol').post(`/v1/workspaces/${ws.id}/join`)).body.code).toBe('suspended');
    const other = await makeWorkspace('zed');
    expect((await as('carol').post(`/v1/workspaces/${other.id}/join`)).body.code).toBe('domain_not_allowed');
  });

  test('join by slug; default keys of deleted roles are dropped; unknown or foreign workspaces look the same', async () => {
    const ws = await makeWorkspace('zed');
    await addRole(ws.id, 'clerk', []);
    await adminSql(`update workspaces set allowed_email_domains='{example.com}', default_role_keys='{clerk,gone}' where id=$1`, [ws.id]);
    const slug = (await adminSql<{ slug: string }>(`select slug from workspaces where id=$1`, [ws.id]))[0].slug;
    const joinable = (await as('dave').get('/v1/workspaces/joinable')).body.find((w: { id: string }) => w.id === ws.id);
    expect(joinable).toEqual({ id: ws.id, name: expect.any(String), slug });
    expect((await as('dave').post(`/v1/workspaces/${slug}/join`)).body).toMatchObject({ userId: SEED.users.dave, role: 'member', roleKeys: ['clerk'] });
    for (const seg of ['01900000-0000-7000-8000-00000000abcd', 'no-such-workspace', 'globex-test']) {
      const r = await as('carol').post(`/v1/workspaces/${seg}/join`);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('domain_not_allowed');
    }
    // an active member joining their own workspace gets their row back (the owner included)
    expect((await as('zed').post(`/v1/workspaces/${ws.id}/join`)).body).toMatchObject({ userId: SEED.users.zed, role: 'owner' });
  });

  test("profile: GET returns the caller's own profile; PATCH updates fullName/email/avatarUrl, ignores other fields", async () => {
    expect((await as('carol').get('/v1/profile')).body).toMatchObject({ id: SEED.users.carol, email: 'carol@example.com' });
    const r = await as('carol').patch('/v1/profile').send({ fullName: 'Carol C.', avatarUrl: null, id: SEED.users.bob });
    expect(r.body).toMatchObject({ id: SEED.users.carol, fullName: 'Carol C.', avatarUrl: null });
    expect(await adminSql(`select full_name from profiles where id=$1`, [SEED.users.bob])).toEqual([{ full_name: 'Bob Patel' }]);
    const e = await as('carol').patch('/v1/profile').send({ email: 'carol.d@example.org', avatarUrl: 'https://img.example/c.png' });
    expect(e.body).toEqual({ id: SEED.users.carol, email: 'carol.d@example.org', fullName: 'Carol C.', avatarUrl: 'https://img.example/c.png' });
    // the auth email is untouched
    expect(await adminSql(`select email::text from identity.users where id=$1`, [SEED.users.carol])).toEqual([{ email: 'carol@example.com' }]);
    expect((await as('carol').patch('/v1/profile').send({ email: 'nope' })).body.code).toBe('validation_failed');
    expect((await as('carol').patch('/v1/profile').send({ fullName: ' ' })).body.code).toBe('validation_failed');
    expect((await as('carol').patch('/v1/profile').send([1])).status).toBeGreaterThanOrEqual(400);
  });
});
