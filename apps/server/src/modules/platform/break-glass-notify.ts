import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/**
 * One `platform_access` notification per active owner (and admin, unless `includeOwnerOnly`) of the workspace. Runs in a
 * transaction with worker claims for `ws` (the `tenant_wall` policy of `notifications` passes for those).
 */
export async function notifyWorkspaceAdmins(
  tx: Transaction<DB>,
  ws: string,
  n: { title: string; body: string; link: string; includeOwnerOnly: boolean },
): Promise<number> {
  const roles = n.includeOwnerOnly ? ['owner'] : ['owner', 'admin'];
  const r = await sql`
    insert into public.notifications (workspace_id, user_id, kind, title, body, link)
    select m.workspace_id, m.user_id, 'platform_access', ${n.title}, ${n.body}, ${n.link}
    from public.workspace_members m
    where m.workspace_id = ${ws}::uuid and m.status = 'active' and m.role = any(${roles}::text[])`.execute(tx);
  return Number(r.numAffectedRows ?? 0);
}
