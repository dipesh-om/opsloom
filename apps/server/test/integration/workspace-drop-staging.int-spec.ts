import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { runDropStagingAccounts } from '../../src/cli/workspace-drop-staging.run';
import { DropError, dropStagingAccounts, STAGING_EMAILS, type DropOptions } from '../../src/cli/workspace-move/drop-staging';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

// (CP-D1-ACCOUNTS-DROP) `workspace-import drop-staging-accounts` against a real database: the two staging accounts of ONE suspended workspace go, with their
// memberships and sessions; a real member, a look-alike address and every other workspace stay; the owner moves to a platform member; a rerun is a no-op; a
// deployment that is not staging refuses before it reads anything.
describe('[tenancy] drop-staging-accounts removes only the staging-only accounts of one suspended workspace', () => {
  let t: TestApp;
  const [APPROVER, OWNER] = STAGING_EMAILS;
  const NEW_OWNER = SEED.users.pat; // a platform member that belongs to no workspace
  const LOOKALIKE = 'x-staging-owner@example.test';

  const ownerClient = async (): Promise<Client> => {
    const u = new URL(process.env.DATABASE_URL_DIRECT!);
    u.username = 'wb_owner';
    u.password = 'wb_owner_local';
    const c = new Client({ connectionString: u.toString() });
    await c.connect();
    return c;
  };
  const run = async (o: Partial<DropOptions> & { workspaceId: string }): Promise<ReturnType<typeof dropStagingAccounts>> => {
    const c = await ownerClient();
    try {
      return await dropStagingAccounts(c, { newOwner: NEW_OWNER, execute: false, deploymentRole: 'staging', ...o });
    } finally {
      await c.end();
    }
  };
  const refusal = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof DropError) return e.code;
      throw e;
    }
    return 'none';
  };
  const userId = async (email: string): Promise<string | undefined> => (await adminSql<{ id: string }>('select id from identity.users where lower(email::text) = $1', [email]))[0]?.id;
  const makeUser = async (email: string): Promise<string> => {
    const id = randomUUID();
    await adminSql(`insert into identity.users (id, email, email_verified, name) values ($1, $2, true, 'Fixture')`, [id, email]);
    return id;
  };
  const members = async (ws: string): Promise<Array<{ user_id: string; role: string }>> =>
    adminSql<{ user_id: string; role: string }>('select user_id, role from public.workspace_members where workspace_id = $1 order by user_id', [ws]);

  /** A suspended workspace owned by staging-owner, with staging-approver, a real member (bob) and a look-alike address as members; one API key by staging-owner. */
  const build = async (state: 'suspended' | 'active' = 'suspended'): Promise<{ ws: string; so: string; sa: string; keyId: string }> => {
    // fresh accounts every time: the staging users are global, so earlier workspaces and users go first (a user of two workspaces is not staging-only)
    await dropCreatedWorkspaces();
    await adminSql('delete from identity.users where lower(email::text) = any($1::text[])', [[...STAGING_EMAILS, LOOKALIKE]]);
    const { id: ws } = await makeWorkspace('alice', { bob: 'member' });
    const so = (await userId(OWNER)) ?? (await makeUser(OWNER));
    const sa = (await userId(APPROVER)) ?? (await makeUser(APPROVER));
    const look = (await userId(LOOKALIKE)) ?? (await makeUser(LOOKALIKE));
    await adminSql(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice]);
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'admin'), ($1, $4, 'member')`, [ws, so, sa, look]);
    await adminSql('update public.workspaces set owner_id = $2 where id = $1', [ws, so]);
    await adminSql(`insert into identity.sessions (id, user_id, token, expires_at) values ($1, $2, $3, now() + interval '1 day')`, [randomUUID(), so, randomBytes(16).toString('hex')]);
    const keyId = randomUUID();
    await adminSql(
      `insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, expires_at, created_by)
       values ($1, $2, 'staging key', 'abcdefghij', decode(repeat('ab', 32), 'hex'), array['rows:read'], now() + interval '30 days', $3)`,
      [ws, keyId, so],
    );
    if (state === 'suspended') await adminSql(`update public.workspaces set status = 'suspended', status_reason = 'restore', status_changed_at = now() where id = $1`, [ws]);
    return { ws, so, sa, keyId };
  };

  beforeAll(async () => {
    t = await createTestApp();
    // a leftover of an interrupted run must not make the first test see more than it made
    await adminSql('delete from identity.users where lower(email::text) = any($1::text[])', [[...STAGING_EMAILS, LOOKALIKE]]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await adminSql('delete from identity.users where lower(email::text) = any($1::text[])', [[...STAGING_EMAILS, LOOKALIKE]]);
    await t?.close();
  });

  it('a dry run counts and keeps everything; --execute removes the two accounts, moves the owner, revokes their key; a rerun is a no-op', async () => {
    const { ws, so, sa, keyId } = await build();
    const before = await members(ws);
    expect(before).toHaveLength(4); // staging-owner, staging-approver, bob, the look-alike

    const dry = await run({ workspaceId: ws });
    expect(dry).toMatchObject({ dryRun: true, userIds: [sa, so].sort(), newOwnerId: NEW_OWNER });
    expect(dry.counts).toMatchObject({ users: 2, memberships: 2, apiKeysRevoked: 1, ownerMoved: 1 });
    expect(await members(ws)).toEqual(before); // nothing kept
    expect(await userId(OWNER)).toBe(so);
    expect((await adminSql('select 1 from public.api_keys where id = $1 and revoked_at is null', [keyId])).length).toBe(1);

    const done = await run({ workspaceId: ws, execute: true });
    expect(done).toMatchObject({ dryRun: false, userIds: dry.userIds });
    expect(done.counts).toEqual(dry.counts);
    expect(await userId(OWNER)).toBeUndefined();
    expect(await userId(APPROVER)).toBeUndefined();
    expect(await adminSql('select 1 from identity.sessions where user_id = $1', [so])).toHaveLength(0);
    expect(await adminSql('select 1 from public.profiles where id = any($1::uuid[])', [[so, sa]])).toHaveLength(0);
    // the real member and the look-alike stay; the new owner is the active owner member and the workspace's owner; it is still suspended
    const after = await members(ws);
    expect(after.map((m) => m.user_id).sort()).toEqual([SEED.users.bob, (await userId(LOOKALIKE))!, NEW_OWNER].sort());
    expect(after.find((m) => m.user_id === NEW_OWNER)?.role).toBe('owner');
    expect((await adminSql<{ owner_id: string; status: string }>('select owner_id, status from public.workspaces where id = $1', [ws]))[0]).toEqual({ owner_id: NEW_OWNER, status: 'suspended' });
    expect((await adminSql<{ revoked_reason: string; revoked_by: string }>('select revoked_reason, revoked_by from public.api_keys where id = $1', [keyId]))[0]).toEqual({
      revoked_reason: 'staging account dropped',
      revoked_by: NEW_OWNER,
    });

    const again = await run({ workspaceId: ws, execute: true });
    expect(again.userIds).toEqual([]);
    expect(await members(ws)).toEqual(after);
  });

  it('a deployment that is not staging (dev, production, unset) refuses before it reads anything', async () => {
    const { ws } = await build();
    for (const deploymentRole of ['dev', 'production', undefined, 'Staging ']) {
      expect(await refusal(run({ workspaceId: ws, execute: true, deploymentRole }))).toBe('not_staging');
    }
    expect(await userId(OWNER)).toBeDefined();
  });

  it('refuses a workspace that is active (no open migration window), accepts one inside an open window', async () => {
    const { ws } = await build('active');
    expect(await refusal(run({ workspaceId: ws, execute: true }))).toBe('workspace_state');
    expect(await userId(OWNER)).toBeDefined();
    await adminSql(`insert into public.migration_windows (workspace_id, opened_by, expires_at) values ($1, $2, now() + interval '24 hours')`, [ws, SEED.users.alice]);
    expect((await run({ workspaceId: ws })).userIds).toHaveLength(2); // a dry run: the window opens it
    expect(await refusal(run({ workspaceId: randomUUID() }))).toBe('workspace_not_found');
  });

  it('refuses an account that is not staging-only: a member elsewhere, a platform member; nothing changes', async () => {
    const { ws, sa } = await build();
    const other = await makeWorkspace('alice');
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')`, [other.id, sa]);
    expect(await refusal(run({ workspaceId: ws, execute: true }))).toBe('member_elsewhere');
    await adminSql('delete from public.workspace_members where workspace_id = $1 and user_id = $2', [other.id, sa]);
    await adminSql(`insert into public.platform_members (user_id, role) values ($1, 'platform_admin')`, [sa]);
    expect(await refusal(run({ workspaceId: ws, execute: true }))).toBe('platform_member');
    await adminSql('delete from public.platform_members where user_id = $1', [sa]);
    expect(await userId(APPROVER)).toBe(sa);
    expect(await members(ws)).toHaveLength(4);
  });

  it('refuses an account that is assigned rows here, or is a migration member mapping target here (FK-free fixtures: replica role)', async () => {
    const { ws, sa } = await build();
    // rows with no table/batch behind them are enough for the guard to see; replica role skips the FKs for this insert only, the workspace delete cascades them away
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query('insert into public.row_assignees (workspace_id, table_id, row_id, user_id) values ($1, $2, $3, $4)', [ws, randomUUID(), randomUUID(), sa]);
      await c.query('commit');
    } finally {
      c.release();
    }
    expect(await refusal(run({ workspaceId: ws, execute: true }))).toBe('assigned_rows');
    await adminSql('delete from public.row_assignees where workspace_id = $1', [ws]);
    const d = await adminClient();
    try {
      await d.query('begin');
      await d.query('set local session_replication_role = replica');
      await d.query(`insert into public.migration_member_ids (workspace_id, legacy_source, legacy_id, user_id, batch_id, written) values ($1, 'legacy', '1', $2, $3, 'created')`, [ws, sa, randomUUID()]);
      await d.query('commit');
    } finally {
      d.release();
    }
    expect(await refusal(run({ workspaceId: ws, execute: true }))).toBe('mapped_people');
    await adminSql('delete from public.migration_member_ids where workspace_id = $1', [ws]);
    expect(await userId(APPROVER)).toBe(sa);
    expect(await members(ws)).toHaveLength(4);
  });

  it('refuses a login that is not wb_owner (login_lacks_right) before it changes anything', async () => {
    const { ws } = await build();
    const c = await adminClient();
    try {
      expect(await refusal(dropStagingAccounts(c as unknown as Client, { workspaceId: ws, newOwner: NEW_OWNER, execute: true, deploymentRole: 'staging' }))).toBe('login_lacks_right');
    } finally {
      c.release();
    }
    expect(await userId(OWNER)).toBeDefined();
  });

  it('refuses a --new-owner that is not a platform member, or is a staging account', async () => {
    const { ws } = await build();
    expect(await refusal(run({ workspaceId: ws, newOwner: SEED.users.bob }))).toBe('new_owner_refused');
    expect(await refusal(run({ workspaceId: ws, newOwner: APPROVER }))).toBe('new_owner_refused');
    expect(await refusal(run({ workspaceId: ws, newOwner: randomUUID() }))).toBe('new_owner_refused');
    expect(await userId(OWNER)).toBeDefined();
  });

  it('the command maps its refusals to exit codes: 0 dry run, 1 not staging, 2 arguments, 3 not staging-only, 4 new owner', async () => {
    const { ws } = await build();
    const u = new URL(process.env.DATABASE_URL_DIRECT!);
    u.username = 'wb_owner';
    u.password = 'wb_owner_local';
    const database = decodeURIComponent(u.pathname.slice(1));
    const env = { WB_IMPORT_DATABASE_URL: u.toString(), WB_DEPLOYMENT_ROLE: 'staging' };
    const args = ['--target', database, '--workspace', ws, '--new-owner', NEW_OWNER];
    const dry = await runDropStagingAccounts(args, env);
    expect(dry.code).toBe(0);
    expect(dry.out.join('\n')).toContain('dry run, nothing kept');
    expect(dry.out.join('\n') + dry.err.join('\n')).not.toMatch(/example\.test|wb_owner_local/); // counts and ids only
    expect((await runDropStagingAccounts(args, { ...env, WB_DEPLOYMENT_ROLE: 'production' })).code).toBe(1);
    expect((await runDropStagingAccounts(['--target', database], env)).code).toBe(2);
    expect((await runDropStagingAccounts(['--target', database, '--workspace', ws, '--execute'], env)).code).toBe(2); // --execute without --new-owner
    expect((await runDropStagingAccounts(args, { WB_DEPLOYMENT_ROLE: 'staging' })).code).toBe(2);
    expect((await runDropStagingAccounts(['--target', database, '--workspace', ws, '--new-owner', SEED.users.bob], env)).code).toBe(4);
  });
});
