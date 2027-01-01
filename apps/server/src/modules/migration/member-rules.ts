import { createHash } from 'node:crypto';
import { type MigrationMemberReason, type MigrationMemberRow, SYSTEM_ROLE_KEYS } from '@wb/types';
import { isE164 } from '../identity/phone';
import { holdsUnmask } from '../workspace/rbac';

// The members writer's row rules with no database and no logging (spec D5, D8, D13, D15, D16). Nothing here ever returns a phone.

const ROLE_KEY = /^[a-z][a-z0-9_]{1,40}$/;
const SYSTEM_KEYS: ReadonlySet<string> = new Set(SYSTEM_ROLE_KEYS);

/** A key that is a phone number: E.164, or only digits (with `+`, spaces, `-`, `.` or brackets) 7 to 15 long. A phone must never be a key (D5). */
export function isPhoneLikeKey(key: string): boolean {
  if (!/^[\d\s+\-().]+$/.test(key)) return false;
  const digits = key.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

/** Why the row is refused by what it says alone, in the spec's order, or `null`. A bad or missing phone refuses the row, never the request. */
export function checkRowShape(row: MigrationMemberRow): MigrationMemberReason | null {
  const phone = row.phone?.trim();
  if (!phone) return 'no_phone';
  if (!isE164(phone)) return 'invalid_phone';
  if (isPhoneLikeKey(row.key)) return 'key_is_phone';
  if (row.role !== undefined && row.role !== 'member') return 'owner_or_admin_refused';
  for (const k of row.roleKeys ?? []) {
    if (SYSTEM_KEYS.has(k)) return 'owner_or_admin_refused';
    if (!ROLE_KEY.test(k)) return 'unknown_role';
  }
  return null;
}

export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}

/**
 * A hash of what the migration wrote for a member: the status, the sorted role keys and the values of `keys` only (the attribute keys it has
 * written). An attribute key outside `keys` is not part of it, so one added to the workspace later never looks like a person's edit.
 */
export function fingerprint(m: { status: string; roleKeys: readonly string[]; attributes: Record<string, unknown> }, keys: readonly string[]): string {
  const covered = [...new Set(keys)].sort();
  const attrs = Object.fromEntries(covered.filter((k) => k in m.attributes).map((k) => [k, canonical(m.attributes[k])]));
  return createHash('sha256').update(JSON.stringify({ s: m.status, r: [...m.roleKeys].sort(), a: attrs })).digest('hex');
}

/** Whether a base `member` holding these role keys would hold `unmask_data`: through a named role or through the workspace's `member` role row (D13). */
export function wouldHoldUnmask(roleKeys: readonly string[], roles: Parameters<typeof holdsUnmask>[1]): boolean {
  return holdsUnmask({ userId: '', role: 'member', roleKeys: [...roleKeys], status: 'active' }, roles);
}

/** A pending invitation (not accepted, not revoked, not expired) to the row's real email (when given) or to the phone's stand-in address. */
export function invitationBlocks(
  inv: { email: string; acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date },
  now: Date,
  email: string | undefined,
  standIn: string,
): boolean {
  if (inv.acceptedAt || inv.revokedAt || inv.expiresAt.getTime() <= now.getTime()) return false;
  const e = inv.email.toLowerCase();
  return e === standIn.toLowerCase() || (email !== undefined && e === email.trim().toLowerCase());
}
