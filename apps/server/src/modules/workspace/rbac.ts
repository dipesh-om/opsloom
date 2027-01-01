import { type BaseRole, type MemberStatus, PERMISSION_KEYS, type PermissionKey, type RoleDTO, SYSTEM_ROLE_KEYS } from '@wb/types';
import { PlatformError } from '../../common/errors';

/**
 * Pure RBAC and anti-escalation rules (spec §5.2). No I/O: callers load the membership and the workspace roles and
 * pass them in. Rule numbers follow the spec's "Anti-escalation rules" list.
 */

/** The parts of a membership the RBAC rules read. */
export interface MemberAuth {
  userId: string;
  role: BaseRole;
  roleKeys: string[];
  status: MemberStatus;
}

const SYSTEM_KEYS: ReadonlySet<string> = new Set(SYSTEM_ROLE_KEYS);
/** The one permission owner/admin do not hold implicitly (spec CE-A3, SP-CB-09). */
export const EXPLICIT_ONLY: PermissionKey = 'unmask_data';
const ADMIN_KEYS: ReadonlySet<string> = new Set(['owner', 'admin']);

/**
 * `private.has_permission` semantics, with one exception (SP-CB-09): owner/admin hold every permission except `unmask_data`,
 * which nobody holds implicitly; it comes only from a role that lists it. Others hold the union of their roles', in catalog order.
 * For owner/admin pass only the custom roles' permissions: what the stored `owner`/`admin` rows say is ignored.
 */
export function permissionsOf(role: BaseRole, rolePermissions: readonly (readonly string[])[]): PermissionKey[] {
  if (role === 'owner' || role === 'admin') {
    const unmask = rolePermissions.some((p) => p.includes(EXPLICIT_ONLY));
    return PERMISSION_KEYS.filter((p) => p !== EXPLICIT_ONLY || unmask);
  }
  const held = new Set(rolePermissions.flat());
  return PERMISSION_KEYS.filter((p) => held.has(p)); // catalog order; unknown keys dropped
}

/** Active owner or admin (holds every permission but unmask_data; can hand out any role). A suspended admin holds nothing. */
export function isAdmin(m: MemberAuth): boolean {
  return m.status !== 'suspended' && (m.role === 'owner' || m.role === 'admin');
}

/** The role keys in force: `[]` when suspended, else the base role followed by the custom keys. */
export function effectiveRoles(m: MemberAuth): string[] {
  return m.status === 'suspended' ? [] : [m.role, ...m.roleKeys];
}

/** Effective permissions: none when suspended, all of them for owner/admin, else the union of the held roles' permissions. */
export function resolvePermissions(m: MemberAuth, roles: readonly Pick<RoleDTO, 'key' | 'permissions'>[]): PermissionKey[] {
  const held = new Set(effectiveRoles(m));
  if (held.size === 0) return [];
  return permissionsOf(
    m.role,
    roles.filter((r) => held.has(r.key) && !(ADMIN_KEYS.has(m.role) && SYSTEM_KEYS.has(r.key))).map((r) => r.permissions),
  );
}

/** Whether this membership would hold `unmask_data` against these roles (the single place the audit flags come from). */
export function holdsUnmask(m: MemberAuth, roles: readonly Pick<RoleDTO, 'key' | 'permissions'>[]): boolean {
  return resolvePermissions({ ...m, status: 'active' }, roles).includes(EXPLICIT_ONLY);
}

const roleLabel = (r: Pick<RoleDTO, 'key'> & Partial<Pick<RoleDTO, 'name'>>): string => r.name || r.key;

/**
 * Rule 1: non-admins can only hand out roles whose permissions they hold. Unknown keys → `unknown_role`. `owner` and
 * `admin` hold every permission whatever their stored array says, so a non-admin can never hand them out.
 */
export function assertGrantableRoles(caller: MemberAuth, callerPerms: readonly PermissionKey[], keys: readonly string[], roles: readonly RoleDTO[]): void {
  const byKey = new Map(roles.map((r) => [r.key, r]));
  const held = new Set(callerPerms);
  const admin = isAdmin(caller);
  for (const key of keys) {
    const role = byKey.get(key);
    if (!role) throw new PlatformError('unknown_role', `There is no role "${key}" in this workspace.`, { key });
    if (admin) continue;
    const missing = role.permissions.filter((p) => !held.has(p));
    if (ADMIN_KEYS.has(key) || missing.length > 0) {
      throw new PlatformError('not_grantable', `You can't hand out "${roleLabel(role)}": it has permissions you don't hold.`, { key, missing });
    }
  }
}

/** Rule 3: custom-role arrays never accept system keys (`not_grantable`); unknown keys → `unknown_role`. */
export function assertCustomKeys(keys: readonly string[], roles: readonly RoleDTO[]): void {
  const known = new Set(roles.map((r) => r.key));
  for (const key of keys) {
    if (SYSTEM_KEYS.has(key)) throw new PlatformError('not_grantable', `"${key}" is a system role and can't be given as a custom role.`, { key });
    if (!known.has(key)) throw new PlatformError('unknown_role', `There is no role "${key}" in this workspace.`, { key });
  }
}

/** Rule 2: non-admins can only create or edit roles within their own permissions. */
export function assertRolePermissionsGrantable(caller: MemberAuth, callerPerms: readonly PermissionKey[], perms: readonly PermissionKey[]): void {
  if (isAdmin(caller)) return;
  const held = new Set(callerPerms);
  const missing = [...new Set(perms)].filter((p) => !held.has(p)); // unknown keys count as not held
  if (missing.length > 0) {
    throw new PlatformError('not_grantable', `You can't grant permissions you don't hold: ${missing.join(', ')}.`, { missing });
  }
}

/**
 * Rule 7: non-admins can't create, change or remove access for a role they hold, base role included. Checks the
 * assigned roles even when suspended (fail closed; a suspended caller is refused earlier anyway).
 */
export function assertAccessGrantable(caller: MemberAuth, roleKey: string): void {
  if (isAdmin(caller)) return;
  if (caller.role === roleKey || caller.roleKeys.includes(roleKey)) {
    throw new PlatformError('not_grantable', `You can't change access for "${roleKey}": you hold that role.`, { key: roleKey });
  }
}
