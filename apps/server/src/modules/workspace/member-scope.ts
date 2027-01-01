import type { PermissionKey, RoleDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { effectiveRoles, isAdmin, type MemberAuth } from './rbac';

/**
 * SP-CB-05 (design sp-cb-05-scoped-member-management.md). A role may confine `manage_members` to the holder's team along
 * one `member` attribute (`workspace_roles.member_scope`). Pure rules first; the team query is `teamOf`.
 */

type ScopedRole = Pick<RoleDTO, 'key' | 'permissions'> & { memberScope?: string | null };

/**
 * The attribute keys a caller's member management is confined to; `null` = the whole workspace. Owners and admins are never
 * scoped. Otherwise, over the held roles that grant `manage_members`: one unscoped role makes the caller unscoped (permissions
 * are a union), else the scopes of those roles. No such role, or a suspended caller: `[]` (nobody; fail closed).
 */
export function callerMemberScope(caller: MemberAuth, roles: readonly ScopedRole[]): string[] | null {
  if (isAdmin(caller)) return null;
  const held = new Set(effectiveRoles(caller));
  const granting = roles.filter((r) => held.has(r.key) && r.permissions.includes('manage_members' as PermissionKey));
  if (granting.length === 0) return [];
  if (granting.some((r) => !r.memberScope)) return null;
  return [...new Set(granting.map((r) => r.memberScope as string))].sort();
}

/** Rule: a scoped caller hands out a `manage_members` role only when it is scoped to one of the caller's own attributes. */
export function assertGrantableScope(scope: readonly string[] | null, keys: readonly string[], roles: readonly ScopedRole[]): void {
  if (scope === null) return;
  const byKey = new Map(roles.map((r) => [r.key, r]));
  for (const key of keys) {
    const r = byKey.get(key);
    if (!r || !r.permissions.includes('manage_members' as PermissionKey)) continue;
    if (!r.memberScope || !scope.includes(r.memberScope)) {
      throw new PlatformError('not_grantable', `You can't hand out "${key}": it manages members beyond your own scope.`, { key });
    }
  }
}

type RoleShape = { permissions: readonly string[]; memberScope?: string | null };

/**
 * A scoped caller changes nothing about who may manage members: no role gains `manage_members`, loses it, or changes its scope
 * (a role is held by people outside the caller's team, and `member` by everyone). Other edits to such a role are fine.
 * `before` is null for a role that does not exist yet.
 */
export function assertRoleScopeUnchanged(scope: readonly string[] | null, before: RoleShape | null, after: RoleShape): void {
  if (scope === null) return;
  const had = before?.permissions.includes('manage_members') ?? false;
  const has = after.permissions.includes('manage_members');
  if (had !== has || (has && (before?.memberScope ?? null) !== (after.memberScope ?? null))) {
    throw new PlatformError('not_grantable', "You can't change which roles manage members: your own member management is limited to your team.");
  }
}

/** A scoped caller may not make a `manage_members` role a default (every joiner would get it, outside their team). */
export function assertNoManageMembersRole(scope: readonly string[] | null, keys: readonly string[], roles: readonly ScopedRole[]): void {
  if (scope === null) return;
  const byKey = new Map(roles.map((r) => [r.key, r]));
  for (const key of keys) {
    if (byKey.get(key)?.permissions.includes('manage_members' as PermissionKey)) {
      throw new PlatformError('not_grantable', `You can't make "${key}" a default: it manages members beyond your own team.`, { key });
    }
  }
}

/**
 * An invitation that gives a scoped caller's invitee a `manage_members` role must place the invitee in the inviter's team along the
 * granted role's own scope attribute (the one the role will act on), not along any other attribute the inviter happens to hold: the
 * attribute names the inviter or a member of their team. Roles without `manage_members` need nothing; an unscoped one is refused
 * earlier by `assertGrantableScope`, and here too (fail closed).
 */
export async function assertInviteePlaced(
  tx: Transaction<DB>,
  workspaceId: string,
  inviterId: string,
  scope: readonly string[] | null,
  roleKeys: readonly string[],
  roles: readonly ScopedRole[],
  attributes: Record<string, unknown>,
): Promise<void> {
  if (scope === null) return;
  const byKey = new Map(roles.map((r) => [r.key, r]));
  const me = inviterId.toLowerCase();
  const outside = () => new PlatformError('forbidden', 'You can only give member management to someone in your own team.', { reason: 'target_outside_scope' });
  for (const k of roleKeys) {
    const r = byKey.get(k);
    if (!r?.permissions.includes('manage_members' as PermissionKey)) continue;
    const key = r.memberScope;
    const v = key ? attributes[key] : undefined;
    if (!key || !scope.includes(key) || typeof v !== 'string') throw outside();
    if (v.toLowerCase() !== me && !(await teamOf(tx, workspaceId, inviterId, [key])).has(v.toLowerCase())) throw outside();
  }
}

/**
 * The members below `userId` along any of `keys`, at any depth, every status (a suspended member stays in scope so it can be
 * reactivated). Cycle safe; the caller is never in their own team. Depth is capped at 10 levels (beyond it a member is out of
 * scope: fail closed). Reads the chain without row locks: a reporting-line change committed mid-request applies from the next request.
 */
export async function teamOf(tx: Transaction<DB>, workspaceId: string, userId: string, keys: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  // only a key that is still a `member` attribute of this workspace counts: a deleted or retyped one leaves nobody in scope
  const live = (
    await sql<{ key: string }>`select key from public.workspace_attributes where workspace_id = ${workspaceId}::uuid and type = 'member' and key = any(${[...keys]}::text[])`.execute(tx)
  ).rows.map((x) => x.key);
  for (const key of live) {
    const r = await sql<{ id: string }>`
      with recursive t(user_id, depth, path) as (
        select m.user_id, 1, array[m.user_id]
        from public.workspace_members m
        where m.workspace_id = ${workspaceId}::uuid and m.user_id <> ${userId}::uuid and m.attributes ->> ${key} = ${userId}::text
        union all
        select m.user_id, t.depth + 1, t.path || m.user_id
        from t join public.workspace_members m
          on m.workspace_id = ${workspaceId}::uuid and m.attributes ->> ${key} = t.user_id::text
        where t.depth < 10 and m.user_id <> ${userId}::uuid and m.user_id <> all(t.path)
      )
      select distinct user_id::text as id from t`.execute(tx);
    for (const row of r.rows) out.add(row.id);
  }
  return out;
}

/** `forbidden` (`target_outside_scope`) unless the caller is unscoped or the target is in their team. */
export async function assertTargetInScope(tx: Transaction<DB>, workspaceId: string, caller: MemberAuth, scope: readonly string[] | null, targetId: string): Promise<void> {
  if (scope === null) return;
  if (scope.length > 0 && (await teamOf(tx, workspaceId, caller.userId, scope)).has(targetId.toLowerCase())) return;
  throw new PlatformError('forbidden', 'You can only manage members of your own team.', { reason: 'target_outside_scope' });
}
