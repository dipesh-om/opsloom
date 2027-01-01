import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/** Workspace second-factor policy (SP1-01c): `settings.mfaRequiredRoles` lists the role keys that need an `aal2` session. */

/** Most role keys one policy may list. */
export const MFA_POLICY_MAX_ROLES = 20;

/** True when any of the actor's roles (`[baseRole, ...roleKeys]`) is listed. */
export function policyCovers(required: readonly string[] | null | undefined, actorRoles: readonly string[]): boolean {
  if (!required || required.length === 0) return false;
  return actorRoles.some((r) => required.includes(r));
}

/** The listed keys, first-seen order, duplicates removed, keys the workspace no longer knows dropped. */
export function normalizePolicyRoles(keys: readonly string[], known: ReadonlySet<string>): { kept: string[]; unknown: string[] } {
  const kept: string[] = [];
  const unknown: string[] = [];
  for (const k of new Set(keys)) (known.has(k) ? kept : unknown).push(k);
  return { kept, unknown };
}

export interface PolicyMember {
  userId: string;
  role: 'owner' | 'admin' | 'member';
  roleKeys: string[];
  enabled: boolean;
}

/** Active members with their second-factor flag (`private.workspace_members_mfa`: empty unless the caller manages the workspace or its members). */
export async function readPolicyMembers(tx: Transaction<DB>, ws: string): Promise<PolicyMember[]> {
  const r = await sql<PolicyMember>`
    select f.user_id as "userId", m.role, m.role_keys as "roleKeys", f.enabled
    from private.workspace_members_mfa(${ws}::uuid) f
    join public.workspace_members m on m.workspace_id = ${ws}::uuid and m.user_id = f.user_id
    order by m.joined_at, m.user_id`.execute(tx);
  return r.rows;
}

/** Role keys the workspace knows: the three base roles and its custom roles. */
export async function knownRoleKeys(tx: Transaction<DB>, ws: string): Promise<Set<string>> {
  const r = await sql<{ key: string }>`select key from public.workspace_roles where workspace_id = ${ws}::uuid`.execute(tx);
  return new Set(['owner', 'admin', 'member', ...r.rows.map((x) => x.key)]);
}

/** Members the policy covers who still have no second factor. */
export function pendingMembers(required: readonly string[], members: readonly PolicyMember[]): PolicyMember[] {
  return members.filter((m) => !m.enabled && policyCovers(required, [m.role, ...m.roleKeys]));
}
