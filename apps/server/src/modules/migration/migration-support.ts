import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';

/** Active owner of the workspace, read as the signed-in user (membership rows are visible to members only). */
export async function assertWorkspaceOwner(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
  const userId = ctx.actor.userId;
  const row = userId
    ? await tx.selectFrom('workspace_members').select('role').where('workspace_id', '=', ctx.workspaceId).where('user_id', '=', userId).where('status', '=', 'active').where('role', '=', 'owner').executeTakeFirst()
    : undefined;
  if (!row) throw new PlatformError('forbidden', 'Only the workspace owner can do that');
}

/** One `activity` notification per active owner and admin: the migration window and key are workspace-wide security events. */
export async function notifyOwnersAndAdmins(tx: Transaction<DB>, ws: string, title: string, body: string): Promise<void> {
  await sql`
    insert into public.notifications (workspace_id, user_id, kind, title, body, link)
    select m.workspace_id, m.user_id, 'activity', ${title}, ${body}, ${`/workspaces/${ws}/settings`}
    from public.workspace_members m
    where m.workspace_id = ${ws}::uuid and m.status = 'active' and m.role = any(array['owner', 'admin'])`.execute(tx);
}

/**
 * The workspace's reserved system user: the actor of migration row writes and the `started_by` of adopted runs. It is only an
 * id: no profile, no auth identity (it cannot log in), no membership (never an assignee candidate, never a four-eyes actor).
 * Created with the first migration key or the first config-as-code run; the same id afterwards.
 */
export async function ensureSystemPrincipal(tx: Transaction<DB>, ws: string): Promise<string> {
  await sql`insert into public.migration_principals (workspace_id) values (${ws}::uuid) on conflict (workspace_id) do nothing`.execute(tx);
  const r = await sql<{ system_user_id: string }>`select system_user_id from public.migration_principals where workspace_id = ${ws}::uuid`.execute(tx);
  return r.rows[0]!.system_user_id;
}

/** The old name (the principal began as the migration's): same function. */
export const ensureMigrationPrincipal = ensureSystemPrincipal;

/** Exclusive side of the migration gate: window open/close, migration-key mint/revoke. Held to the end of the transaction. */
export async function lockMigrationGate(tx: Transaction<DB>, ws: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext(${'wb.migration:' + ws}))`.execute(tx);
}
