import { Injectable } from '@nestjs/common';
import type { BaseRole, PermissionKey } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { type MemberAuth, resolvePermissions } from './rbac';

const BASE_ROLES: ReadonlySet<string> = new Set<BaseRole>(['owner', 'admin', 'member']);

/**
 * The caller's membership as the RBAC rules read it, from the tenant context TenantGuard filled
 * (`actor.roles = [baseRole, ...roleKeys]`, active members only). No user or no base role → null (holds nothing).
 */
export function memberAuthOf(ctx: TenantContext): MemberAuth | null {
  const [role, ...roleKeys] = ctx.actor.roles;
  if (ctx.actor.kind !== 'user' || !ctx.actor.userId || !role || !BASE_ROLES.has(role)) return null;
  return { userId: ctx.actor.userId, role: role as BaseRole, roleKeys, status: 'active' };
}

/** Throws 403 `missing_permission` with `details {permission}` unless `perm` is in `held`. */
export function assertPermission(held: readonly PermissionKey[], perm: PermissionKey): void {
  if (!held.includes(perm)) throw new PlatformError('missing_permission', `You need the "${perm}" permission for this.`, { permission: perm });
}

/**
 * Workspace permissions of the caller (spec §5.2): owner/admin hold all but `unmask_data` (SP-CB-09); others the union of their roles' permissions
 * from `workspace_roles`. Used by `@RequirePermission` and by services that need the caller's permissions (e.g. the
 * anti-escalation rules of Tasks 5–7, 11).
 */
@Injectable()
export class PermissionService {
  constructor(private readonly db: DbService) {}

  /** The caller's effective permissions, read in `tx` (the caller's transaction). */
  async permissionsIn(tx: Transaction<DB>, ctx: TenantContext): Promise<PermissionKey[]> {
    const m = memberAuthOf(ctx);
    if (!m) return [];
    const keys = [m.role, ...m.roleKeys];
    const roles = await sql<{ key: string; permissions: PermissionKey[] }>`
      select key, permissions from public.workspace_roles
      where workspace_id = ${ctx.workspaceId}::uuid and key = any(${keys}::text[])`.execute(tx);
    return resolvePermissions(m, roles.rows);
  }

  /** `missing_permission` unless the caller holds `perm`; in `tx` when given, else in its own tenant transaction. */
  async require(ctx: TenantContext, perm: PermissionKey, tx?: Transaction<DB>): Promise<PermissionKey[]> {
    const held = tx ? await this.permissionsIn(tx, ctx) : await this.db.withTenant(ctx, (t) => this.permissionsIn(t, ctx));
    assertPermission(held, perm);
    return held;
  }

  /** `missing_permission` (naming the first key) unless the caller holds at least one of `perms`. */
  async requireAny(ctx: TenantContext, perms: readonly PermissionKey[], tx?: Transaction<DB>): Promise<PermissionKey[]> {
    const held = tx ? await this.permissionsIn(tx, ctx) : await this.db.withTenant(ctx, (t) => this.permissionsIn(t, ctx));
    if (!perms.some((p) => held.includes(p))) assertPermission(held, perms[0]!);
    return held;
  }
}
