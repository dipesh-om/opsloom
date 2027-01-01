// What the caller may do to a member row, mirroring the server's anti-escalation rules (02-interfaces, rules 4-5):
// the owner row is protected; only the owner changes admins or transfers ownership; a `manage_members` holder can't
// edit or suspend themselves. Pure (imported by `node --test`); the server re-checks every request.
import { can, isOwnerOrAdmin } from "@wb/core/permissions";
import type { MemberDTO, MeDTO, RoleDTO } from "@wb/types";

type Actor = Pick<MeDTO, "userId" | "role" | "permissions">;

export type MemberActions = { editRoles: boolean; editAdmin: boolean; suspend: boolean; remove: boolean; transfer: boolean };

export function memberActions(me: Actor, target: MemberDTO): MemberActions {
  const self = target.userId === me.userId;
  const isOwner = me.role === "owner";
  if (target.role === "owner") return { editRoles: false, editAdmin: false, suspend: false, remove: false, transfer: false };
  // Editing needs manage_members, never on oneself, and an admin's row is the owner's to change.
  const editable = can(me, "manage_members") && !self && (target.role !== "admin" || isOwner);
  return {
    editRoles: editable,
    // The base role (admin or member) is the owner's to change.
    editAdmin: isOwner && !self,
    suspend: editable,
    // Anyone but the owner may leave; removing someone else follows editing.
    remove: editable || self,
    transfer: isOwner && !self && target.status === "active",
  };
}

/**
 * Custom roles the caller may hand out (owners and admins any; others only roles whose permissions they hold).
 * System roles are never offered; `keep` are keys already assigned, which stay visible so they can be removed.
 */
export function grantableRoles(roles: readonly RoleDTO[], me: Pick<MeDTO, "role" | "permissions">, keep: readonly string[] = []): RoleDTO[] {
  const mine = new Set<string>(me.permissions);
  return roles.filter((r) => !r.isSystem && (isOwnerOrAdmin(me.role) || keep.includes(r.key) || r.permissions.every((p) => mine.has(p))));
}

/** The base roles the caller may invite people as. */
export function inviteBaseRoles(me: Pick<MeDTO, "role">): ("member" | "admin")[] {
  return isOwnerOrAdmin(me.role) ? ["member", "admin"] : ["member"];
}

/** `keys` without those no longer in the grantable list (held invite roles can go stale). */
export function pruneRoleKeys(keys: readonly string[], grantable: readonly Pick<RoleDTO, "key">[]): string[] {
  const ok = new Set(grantable.map((r) => r.key));
  return keys.filter((k) => ok.has(k));
}
