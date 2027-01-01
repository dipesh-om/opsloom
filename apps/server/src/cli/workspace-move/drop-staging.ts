// `workspace-import drop-staging-accounts`: removes the two STAGING-ONLY accounts the staging bootstrap makes (staging-owner@example.test and
// staging-approver@example.test) from ONE suspended workspace, after a restore and before activate. One transaction; a dry run (the default) does
// everything and rolls back, so its counts are the ones --execute removes. It prints counts and ids, never a secret or an address.
//
// What is removed, for the staging accounts that are members of the named workspace and of no other:
//   - their identity.users rows: sessions, accounts, two-factor rows, security events, profiles, workspace memberships and notifications go with them
//     (ON DELETE CASCADE in the schema); invited_by / status_changed_by and the like are set to null (ON DELETE SET NULL);
//   - their rows in this workspace that no foreign key reaches: notification preferences, row followers, table state, idempotency keys, integration rate counters;
//   - their API keys in this workspace are REVOKED (not deleted: a revoked key keeps its evidence), by the new owner.
// The workspace's owner (workspaces.owner_id has no cascade) moves to --new-owner, a platform member, who becomes the workspace's active owner member.
// What stays: authored history that holds a user id with no foreign key (created_by, actor_id, audit rows): an id that no account answers to any more.
//
// Refused (nothing changes): not a staging deployment (WB_DEPLOYMENT_ROLE must be exactly `staging`: dev, production and unset are refused); the login is not
// wb_owner; the workspace is missing, or is neither suspended nor inside an open migration window; a staging account is also a member or owner of another workspace
// or a platform member (a break-glass grant counts); a staging account is assigned rows or is a migration member mapping here; --new-owner is not a platform member.
import type { Client } from 'pg';

export const STAGING_EMAILS = ['staging-approver@example.test', 'staging-owner@example.test'] as const;
const OWNER_LOGIN = 'wb_owner';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REVOKE_REASON = 'staging account dropped';

export type DropCode =
  | 'not_staging'
  | 'login_lacks_right'
  | 'bad_arguments'
  | 'workspace_not_found'
  | 'workspace_state'
  | 'member_elsewhere'
  | 'platform_member'
  | 'assigned_rows'
  | 'mapped_people'
  | 'new_owner_refused';

/** Stable codes, fixed messages (no id, no address, no row value). */
export class DropError extends Error {
  constructor(
    readonly code: DropCode,
    message: string,
  ) {
    super(message);
    this.name = 'DropError';
  }
}

export interface DropOptions {
  workspaceId: string;
  /** A user id or an email address; must be a platform member, and not a staging account. */
  newOwner: string;
  execute: boolean;
  /** WB_DEPLOYMENT_ROLE of this process. */
  deploymentRole: string | undefined;
  log?: (line: string) => void;
}

export interface DropResult {
  dryRun: boolean;
  workspaceId: string;
  /** The ids of the accounts that match (and are removed with --execute); empty when there is nothing to do. */
  userIds: string[];
  counts: {
    users: number;
    memberships: number;
    preferences: number;
    followers: number;
    tableState: number;
    idempotency: number;
    integrationRate: number;
    apiKeysRevoked: number;
    ownerMoved: number;
    auditRowsKept: number;
  };
  newOwnerId: string;
}

const n = (v: unknown): number => Number((v as { n?: unknown } | undefined)?.n ?? 0);

export async function dropStagingAccounts(db: Client, opts: DropOptions): Promise<DropResult> {
  if (opts.deploymentRole !== 'staging') throw new DropError('not_staging', 'WB_DEPLOYMENT_ROLE must be `staging`: this runs on a staging deployment only (never dev, never production)');
  const ws = opts.workspaceId.toLowerCase();
  if (!UUID.test(ws)) throw new DropError('bad_arguments', '--workspace must be a workspace id (a uuid)');
  const ownerRef = opts.newOwner.trim().toLowerCase();
  if (ownerRef === '') throw new DropError('bad_arguments', '--new-owner is required');
  if (STAGING_EMAILS.includes(ownerRef as (typeof STAGING_EMAILS)[number])) throw new DropError('new_owner_refused', '--new-owner cannot be a staging account');
  const one = async (sql: string, params: unknown[] = []): Promise<Record<string, unknown> | undefined> => (await db.query(sql, params)).rows[0] as Record<string, unknown> | undefined;
  const count = async (sql: string, params: unknown[]): Promise<number> => n(await one(sql, params));

  const who = await one('select session_user::text as s');
  if (who?.s !== OWNER_LOGIN) throw new DropError('login_lacks_right', `the login must be ${OWNER_LOGIN}`);

  await db.query('begin');
  try {
    // a stalled lock or query ends as an error instead of a hang
    await db.query("set local lock_timeout = '15s'");
    await db.query("set local statement_timeout = '120s'");

    const w = await one('select id, status, owner_id from public.workspaces where id = $1 for update', [ws]);
    if (!w) throw new DropError('workspace_not_found', 'no workspace has that id on the target');
    const windowOpen = await count(
      'select count(*) as n from public.migration_windows where workspace_id = $1 and closed_at is null and expires_at > now()',
      [ws],
    );
    if (w.status === 'deleting' || (w.status !== 'suspended' && windowOpen === 0)) {
      throw new DropError('workspace_state', 'the workspace must be suspended, or inside an open migration window (and not scheduled for deletion)');
    }

    // the selector: exactly these two addresses (case-insensitive, whole address), and only when they belong to THIS workspace
    const found = (
      await db.query(
        `select u.id from identity.users u
          where lower(u.email::text) = any($1::text[])
            and exists (select 1 from public.workspace_members m where m.workspace_id = $2 and m.user_id = u.id)
          order by u.id`,
        [STAGING_EMAILS, ws],
      )
    ).rows.map((r) => String((r as { id: unknown }).id));

    const empty = {
      users: 0, memberships: 0, preferences: 0, followers: 0, tableState: 0, idempotency: 0, integrationRate: 0, apiKeysRevoked: 0, ownerMoved: 0, auditRowsKept: 0,
    };
    if (found.length === 0) {
      await db.query('rollback');
      return { dryRun: !opts.execute, workspaceId: ws, userIds: [], counts: empty, newOwnerId: '' };
    }

    // (after the no-op return: a rerun with nothing left to drop does not need --new-owner)
    const owner = await one(
      `select u.id from identity.users u join public.platform_members p on p.user_id = u.id
        where ${UUID.test(ownerRef) ? 'u.id = $1::uuid' : 'lower(u.email::text) = $1'}`,
      [ownerRef],
    );
    if (!owner) throw new DropError('new_owner_refused', '--new-owner must be an existing platform member');
    const newOwnerId = String(owner.id);

    // a staging account that is anything more than a member of this workspace is not staging-only
    if (await count('select count(*) as n from public.workspace_members where user_id = any($1::uuid[]) and workspace_id <> $2', [found, ws]) > 0
      || await count('select count(*) as n from public.workspaces where owner_id = any($1::uuid[]) and id <> $2', [found, ws]) > 0) {
      throw new DropError('member_elsewhere', 'a staging account is also a member or the owner of another workspace: it is not staging-only');
    }
    if (await count('select count(*) as n from public.platform_members where user_id = any($1::uuid[])', [found]) > 0
      || await count('select count(*) as n from public.platform_access_grants where user_id = any($1::uuid[])', [found]) > 0) {
      throw new DropError('platform_member', 'a staging account is a platform member or holds a platform access grant: it is not staging-only');
    }
    if (await count('select count(*) as n from public.row_assignees where workspace_id = $1 and user_id = any($2::uuid[])', [ws, found]) > 0) {
      throw new DropError('assigned_rows', 'a staging account is assigned rows in this workspace: reassign them first');
    }
    if (await count('select count(*) as n from public.migration_member_ids where workspace_id = $1 and user_id = any($2::uuid[])', [ws, found]) > 0) {
      throw new DropError('mapped_people', 'a staging account is the target of a migration member mapping in this workspace');
    }

    const counts = { ...empty, users: found.length };
    counts.memberships = await count('select count(*) as n from public.workspace_members where workspace_id = $1 and user_id = any($2::uuid[])', [ws, found]);
    counts.auditRowsKept = await count('select count(*) as n from public.audit_log where workspace_id = $1 and actor_id = any($2::uuid[])', [ws, found]);

    // keys first: a key made by the account must not outlive it (revoked keys stay as evidence; an already revoked one is not touched)
    counts.apiKeysRevoked = (
      await db.query(
        `update public.api_keys set revoked_at = now(), revoked_reason = $3, revoked_by = $4
          where workspace_id = $1 and created_by = any($2::uuid[]) and revoked_at is null`,
        [ws, found, REVOKE_REASON, newOwnerId],
      )
    ).rowCount ?? 0;
    counts.preferences = (await db.query('delete from public.notification_user_preferences where workspace_id = $1 and user_id = any($2::uuid[])', [ws, found])).rowCount ?? 0;
    counts.followers = (await db.query('delete from public.row_followers where workspace_id = $1 and user_id = any($2::uuid[])', [ws, found])).rowCount ?? 0;
    counts.tableState = (await db.query('delete from public.table_user_state where workspace_id = $1 and user_id = any($2::uuid[])', [ws, found])).rowCount ?? 0;
    counts.idempotency = (await db.query('delete from public.request_idempotency where workspace_id = $1 and actor_id = any($2::uuid[])', [ws, found])).rowCount ?? 0;
    counts.integrationRate = (await db.query('delete from public.integration_rate where workspace_id = $1 and actor_id = any($2::uuid[])', [ws, found])).rowCount ?? 0;

    // the owner: memberships of the staging accounts go first (one owner per workspace), then the new owner becomes the active owner member
    await db.query('delete from public.workspace_members where workspace_id = $1 and user_id = any($2::uuid[])', [ws, found]);
    if (found.includes(String(w.owner_id))) {
      await db.query('update public.workspaces set owner_id = $2 where id = $1', [ws, newOwnerId]);
      counts.ownerMoved = 1;
    }
    const keepOwnerMember = await count('select count(*) as n from public.workspace_members where workspace_id = $1 and role = $2 and status = $3', [ws, 'owner', 'active']);
    if (counts.ownerMoved === 1 || keepOwnerMember === 0) {
      await db.query(
        `insert into public.workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'owner', 'active')
         on conflict (workspace_id, user_id) do update set role = 'owner', status = 'active'`,
        [ws, newOwnerId],
      );
    }

    // the accounts: the cascade takes sessions, accounts, two-factor rows, security events, profiles and notifications
    const removed = (await db.query('delete from identity.users where id = any($1::uuid[])', [found])).rowCount ?? 0;
    if (removed !== found.length) throw new DropError('workspace_state', 'the accounts could not all be removed');

    if (opts.execute) await db.query('commit');
    else await db.query('rollback');
    return { dryRun: !opts.execute, workspaceId: ws, userIds: found, counts, newOwnerId };
  } catch (e) {
    await db.query('rollback').catch(() => undefined);
    throw e;
  }
}
