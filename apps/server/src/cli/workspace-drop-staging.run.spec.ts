import type { Client } from 'pg';
import { DROP_USAGE, parseDropArgs, runDropStagingAccounts } from './workspace-drop-staging.run';
import { DropError, dropStagingAccounts, STAGING_EMAILS } from './workspace-move/drop-staging';
import { runCli } from './workspace-import.run';

const WS = '11111111-2222-4333-8444-555555555555';
const OWNER = '17171717-1717-1717-1717-171717171717';

/** A client that answers by matching the statement; every statement is recorded. */
function fake(answer: (sql: string, params: unknown[]) => { rows?: unknown[]; rowCount?: number } | undefined): { client: Client; sqls: string[] } {
  const sqls: string[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      sqls.push(sql);
      return { rows: [], rowCount: 0, ...(answer(sql, params) ?? {}) };
    },
  } as unknown as Client;
  return { client, sqls };
}
const opts = { workspaceId: WS, newOwner: OWNER, execute: true, deploymentRole: 'staging' as string | undefined };
const code = async (p: Promise<unknown>): Promise<string> => p.then(() => 'none', (e) => (e instanceof DropError ? e.code : 'other'));

describe('[tenancy] parseDropArgs', () => {
  it('takes exactly --target, --workspace, --new-owner and an optional --execute', () => {
    expect(parseDropArgs(['--target', 'db', '--workspace', WS, '--new-owner', 'a@b.c'])).toEqual({ target: 'db', workspace: WS, newOwner: 'a@b.c', execute: false });
    expect(parseDropArgs(['--execute', '--target', 'db', '--workspace', WS, '--new-owner', OWNER])?.execute).toBe(true);
  });
  it.each([
    [[]],
    [['--target', 'db', '--workspace', WS]],
    [['--target', 'db', '--workspace', WS, '--new-owner']],
    [['--target', '--workspace', WS, '--new-owner', OWNER]],
    [['--target', 'db', '--workspace', WS, '--new-owner', OWNER, '--execute', '--execute']],
    [['--target', 'db', '--target', 'x', '--workspace', WS, '--new-owner', OWNER]],
    [['--target', 'db', '--workspace', WS, '--new-owner', OWNER, '--force']],
  ])('refuses %j', (argv) => expect(parseDropArgs(argv as string[])).toBeNull());
});

describe('[tenancy] dropStagingAccounts guards', () => {
  it.each([[undefined], ['dev'], ['production'], ['Staging'], ['staging ']])('role %j is refused before any query', async (deploymentRole) => {
    const { client, sqls } = fake(() => undefined);
    expect(await code(dropStagingAccounts(client, { ...opts, deploymentRole }))).toBe('not_staging');
    expect(sqls).toEqual([]);
  });
  it('refuses a bad workspace id, an empty owner and a staging address as the owner before any query', async () => {
    const { client, sqls } = fake(() => undefined);
    expect(await code(dropStagingAccounts(client, { ...opts, workspaceId: 'x' }))).toBe('bad_arguments');
    expect(await code(dropStagingAccounts(client, { ...opts, newOwner: '  ' }))).toBe('bad_arguments');
    for (const e of STAGING_EMAILS) expect(await code(dropStagingAccounts(client, { ...opts, newOwner: e.toUpperCase() }))).toBe('new_owner_refused');
    expect(sqls).toEqual([]);
  });
  it('refuses a login that is not wb_owner before it begins', async () => {
    const { client, sqls } = fake((s) => (s.includes('session_user') ? { rows: [{ s: 'app' }] } : undefined));
    expect(await code(dropStagingAccounts(client, opts))).toBe('login_lacks_right');
    expect(sqls.some((s) => s === 'begin')).toBe(false);
  });
  const base = (extra: (s: string) => { rows?: unknown[]; rowCount?: number } | undefined, status = 'suspended') =>
    fake((s) => {
      if (s.includes('session_user')) return { rows: [{ s: 'wb_owner' }] };
      if (s.includes('from public.workspaces where id')) return { rows: [{ id: WS, status, owner_id: 'u1' }] };
      if (s.includes('migration_windows')) return { rows: [{ n: 0 }] };
      if (s.includes('platform_members p')) return { rows: [{ id: OWNER }] };
      return extra(s);
    });
  it('refuses an active workspace with no open window and a deleting one, and rolls back', async () => {
    const a = base(() => undefined, 'active');
    expect(await code(dropStagingAccounts(a.client, opts))).toBe('workspace_state');
    expect(a.sqls.at(-1)).toBe('rollback');
    expect(await code(dropStagingAccounts(base(() => undefined, 'deleting').client, opts))).toBe('workspace_state');
  });
  it('a workspace with no staging account is a no-op that changes nothing, even with --execute', async () => {
    const f = base(() => undefined);
    const r = await dropStagingAccounts(f.client, opts);
    expect(r.userIds).toEqual([]);
    expect(f.sqls.some((s) => /^(delete|update|insert)/i.test(s.trim()))).toBe(false);
    expect(f.sqls).not.toContain('commit');
  });
  it('a rerun with nothing left to drop is a no-op even if --new-owner is not a platform member', async () => {
    const f = fake((s) => (s.includes('session_user') ? { rows: [{ s: 'wb_owner' }] } : s.includes('from public.workspaces where id') ? { rows: [{ id: WS, status: 'suspended', owner_id: 'u1' }] } : undefined));
    expect((await dropStagingAccounts(f.client, { ...opts, newOwner: 'nobody@example.com' })).userIds).toEqual([]);
  });
  it('the selector is the two whole addresses, within this workspace (a look-alike address is not matched by it)', async () => {
    let params: unknown[] = [];
    const f = base((s) => {
      if (s.includes('lower(u.email::text) = any')) return { rows: [] };
      return undefined;
    });
    const spy = f.client.query.bind(f.client) as (s: string, p?: unknown[]) => Promise<unknown>;
    (f.client as unknown as { query: unknown }).query = async (s: string, p: unknown[] = []) => {
      if (s.includes('lower(u.email::text) = any')) params = p;
      return spy(s, p);
    };
    await dropStagingAccounts(f.client, opts);
    expect(params[0]).toEqual(['staging-approver@example.test', 'staging-owner@example.test']);
    expect(params[1]).toBe(WS);
  });
  it.each([
    ['member_elsewhere', 'public.workspace_members where user_id'],
    ['platform_member', 'public.platform_members where user_id'],
    ['assigned_rows', 'row_assignees'],
    ['mapped_people', 'migration_member_ids'],
  ])('refuses with %s and rolls back', async (expected, needle) => {
    const f = base((s) => {
      if (s.includes('lower(u.email::text) = any')) return { rows: [{ id: 'u1' }] };
      if (s.includes(needle)) return { rows: [{ n: 1 }] };
      return undefined;
    });
    expect(await code(dropStagingAccounts(f.client, opts))).toBe(expected);
    expect(f.sqls.at(-1)).toBe('rollback');
    expect(f.sqls.some((s) => /^delete from identity/i.test(s))).toBe(false);
  });
  it('a dry run rolls back and never commits; --execute commits', async () => {
    const mk = () =>
      base((s) => {
        if (s.includes('lower(u.email::text) = any')) return { rows: [{ id: 'u1' }] };
        if (s.startsWith('delete from identity.users')) return { rowCount: 1 };
        return undefined;
      });
    const dry = mk();
    expect((await dropStagingAccounts(dry.client, { ...opts, execute: false })).dryRun).toBe(true);
    expect(dry.sqls.at(-1)).toBe('rollback');
    expect(dry.sqls).not.toContain('commit');
    const live = mk();
    expect((await dropStagingAccounts(live.client, opts)).counts.ownerMoved).toBe(1);
    expect(live.sqls.at(-1)).toBe('commit');
  });
});

describe('[tenancy] runDropStagingAccounts', () => {
  const args = ['--target', 'db', '--workspace', WS, '--new-owner', OWNER];
  it('exit 2 for wrong arguments or no connection variable, before it connects', async () => {
    expect((await runDropStagingAccounts([], {})).code).toBe(2);
    const r = await runDropStagingAccounts(args, { WB_DEPLOYMENT_ROLE: 'staging' });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toContain('WB_IMPORT_DATABASE_URL');
  });
  it('--help prints the usage and exits 0', async () => {
    expect(await runDropStagingAccounts(['--help'], {})).toEqual({ code: 0, out: [DROP_USAGE], err: [] });
  });
  it('a connection failure is exit 5 and echoes neither the password nor the host', async () => {
    const r = await runDropStagingAccounts(args, { WB_IMPORT_DATABASE_URL: 'postgres://wb_owner:s3cretpw@127.0.0.1:1/x', WB_DEPLOYMENT_ROLE: 'staging' });
    expect(r.code).toBe(5);
    expect(r.err.join('\n')).not.toMatch(/s3cretpw|127\.0\.0\.1/);
  });
});

describe('[tenancy] workspace-import registers drop-staging-accounts', () => {
  it('routes to the subcommand (a bad argument list answers with its exit 2)', async () => {
    const r = await runCli(['drop-staging-accounts', '--target', 'db'], {});
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toContain('drop-staging-accounts');
  });
});
