import type { ApiKeyScope, AuditEntryInput } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { tryGetRequestContext, type TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { withRole } from '../tables/ddl/ddl-executor';
import { assertPermission, hasPermission } from '../tables/permission';

/** What a config call needs: read (export, status, secrets list), plan (plan, diff, verify), apply (apply, push, rollback). */
export type ConfigNeed = 'read' | 'plan' | 'apply';

/**
 * Who a config call acts as. `userId` is what the call's rows and audit entries are attributed to: the calling admin for a session, and
 * for an API key the admin who created the key (`api_keys.created_by`; `apiKeyId` names the key and stays in audit and the deployment row).
 * There is no system principal: a key acts as a real person, who must still be an active member of the workspace.
 */
export interface ConfigActor {
  kind: 'user' | 'key';
  userId: string;
  apiKeyId?: string;
}

const NEED_SCOPE: Record<ConfigNeed, ApiKeyScope> = { read: 'config:read', plan: 'config:plan', apply: 'config:apply' };

/**
 * The one door of every config route, inside the call's transaction. A user session needs `manage_workspace` or `manage_tables` to
 * read or plan and `manage_workspace` to apply (checked in the database, `assertPermission`). An API key needs the scope of the need
 * (`config:read`, `config:plan`, `config:apply`; one scope does not cover another) and acts as the key's creator, who must still be an
 * active member of the workspace holding what a session needs for the same call (`manage_workspace` or `manage_tables` to read or plan,
 * `manage_workspace` to apply); otherwise the call is refused, reads included (`key_creator_unavailable`).
 * Anything else (an internal token, a worker) is refused, and so is a break-glass session for plan and apply (it reads only).
 */
export async function configGate(tx: Transaction<DB>, ctx: TenantContext, need: ConfigNeed): Promise<ConfigActor> {
  const ws = ctx.workspaceId;
  const keyId = ctx.actor.apiKeyId;
  if (keyId) {
    const key = tryGetRequestContext()?.apiKey;
    if (!key || key.id !== keyId || key.workspaceId !== ws || !key.scopes.includes(NEED_SCOPE[need])) {
      throw new PlatformError('forbidden', `This route needs an API key with the ${NEED_SCOPE[need]} scope`);
    }
    return { kind: 'key', userId: await keyCreator(tx, ws, keyId, need), apiKeyId: keyId };
  }
  const caller = ctx.actor.userId;
  if (ctx.actor.kind !== 'user' || !caller) throw new PlatformError('forbidden', 'Config needs a signed-in user or an API key');
  if (need !== 'read' && ctx.actor.breakGlass) throw new PlatformError('forbidden', 'A break-glass session reads only');
  if (need === 'apply') await assertPermission(tx, ws, 'manage_workspace');
  else if (!(await hasPermission(tx, ws, 'manage_workspace'))) await assertPermission(tx, ws, 'manage_tables');
  return { kind: 'user', userId: caller };
}

/**
 * The key's creator, checked against the current membership: a key's transaction carries no user, so the membership rows are read directly
 * (as `wb_app`). Fails closed: no creator, no active membership, or too little permission is `403 key_creator_unavailable`. The creator
 * must hold what a session needs for the same call: `manage_workspace` or `manage_tables` to read or plan, `manage_workspace` to apply.
 */
export async function keyCreator(tx: Transaction<DB>, ws: string, keyId: string, need: ConfigNeed): Promise<string> {
  const row = await withRole(tx, 'wb_app', async () =>
    (
      await sql<{ created_by: string | null; active: boolean; may_workspace: boolean; may_tables: boolean }>`
        select k.created_by,
          coalesce(m.status = 'active', false) active,
          coalesce(m.role in ('owner', 'admin') or exists (
            select 1 from public.workspace_roles r
            where r.workspace_id = m.workspace_id and r.key = any (array[m.role] || m.role_keys) and 'manage_workspace' = any (r.permissions)), false) may_workspace,
          coalesce(exists (
            select 1 from public.workspace_roles r
            where r.workspace_id = m.workspace_id and r.key = any (array[m.role] || m.role_keys) and 'manage_tables' = any (r.permissions)), false) may_tables
        from public.api_keys k
        left join public.workspace_members m on m.workspace_id = k.workspace_id and m.user_id = k.created_by
        where k.workspace_id = ${ws}::uuid and k.id = ${keyId}::uuid`.execute(tx)
    ).rows[0],
  );
  if (!row?.created_by || !row.active || !(row.may_workspace || (need !== 'apply' && row.may_tables))) {
    throw new PlatformError('forbidden', 'The creator of this API key is no longer able to act in this workspace', { reason: 'key_creator_unavailable' });
  }
  return row.created_by;
}

/**
 * Whether the key's creator holds `design_workflows` workspace-wide (owner/admin, or a role of theirs with it), read as `wb_app` like `keyCreator`.
 * A key has no roles of its own, so this is the design-rights check a session gets per workflow: sample runs refuse a key whose creator has lost it.
 */
export async function keyCreatorCanDesign(tx: Transaction<DB>, ws: string, userId: string): Promise<boolean> {
  return withRole(tx, 'wb_app', async () =>
    (
      await sql<{ ok: boolean }>`
        select coalesce(m.status = 'active' and (m.role in ('owner', 'admin') or exists (
          select 1 from public.workspace_roles r
          where r.workspace_id = m.workspace_id and r.key = any (array[m.role] || m.role_keys) and 'design_workflows' = any (r.permissions))), false) ok
        from public.workspace_members m
        where m.workspace_id = ${ws}::uuid and m.user_id = ${userId}::uuid`.execute(tx)
    ).rows[0]?.ok ?? false,
  );
}

/**
 * The context to write rows and audit entries with. ATTRIBUTION ONLY: it names who the writes belong to (the actor's user, the key's
 * creator for a key) and must never open a transaction. The key's id stays on the context.
 */
export function configWriteContext(ctx: TenantContext, actor: ConfigActor): TenantContext {
  return { ...ctx, actor: { ...ctx.actor, userId: actor.userId, ...(actor.apiKeyId ? { apiKeyId: actor.apiKeyId } : {}) } };
}

/** An audit entry whose data also names the key when the actor is a key's creator. */
export function configAuditEntry(actor: ConfigActor, entry: AuditEntryInput): AuditEntryInput {
  return actor.apiKeyId ? { ...entry, data: { ...entry.data, apiKeyId: actor.apiKeyId } } : entry;
}
