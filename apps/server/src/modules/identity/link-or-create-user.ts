import { type Kysely, sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { isE164, isPhoneEmail } from './phone';

type Queryable = Kysely<DB> | Transaction<DB>;

/** A phone in E.164 and/or a real email; `name` is only used when the person is created. */
export interface PersonKey {
  phone?: string;
  email?: string;
  name?: string;
}
export type RefusedReason = 'no_key' | 'no_phone' | 'email_only' | 'bad_phone' | 'bad_email' | 'conflict';
export type LinkResult =
  | { outcome: 'linked'; userId: string; matchedBy: 'phone' | 'email' | 'both' }
  | { outcome: 'created'; userId: string }
  | { outcome: 'refused'; reason: RefusedReason };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STAND_IN = /^p(\d+)@/i;

/**
 * The key the function is called with, or why there is none. A phone-only source person has the stand-in address
 * `p<digits>@phone.invalid` as their email: it becomes the phone, and is never passed as an email.
 */
export function personKeyFor(person: PersonKey): { phone: string | null; email: string | null; name: string } | { refused: RefusedReason } {
  let phone = person.phone?.trim() || null;
  let email = person.email?.trim() || null;
  const name = person.name?.trim() ?? '';
  if (email && isPhoneEmail(email)) {
    const digits = STAND_IN.exec(email)?.[1];
    if (!digits) return { refused: 'bad_email' };
    phone ??= `+${digits}`;
    email = null;
  }
  if (!phone && !email) return { refused: 'no_key' };
  if (phone && !isE164(phone)) return { refused: 'bad_phone' };
  if (email && !EMAIL_RE.test(email)) return { refused: 'bad_email' };
  return { phone, email, name };
}

type Row = { outcome: 'linked' | 'created' | 'refused'; user_id: string | null; matched_by: string | null };

/**
 * Links the person to the one global user with their phone or email, or creates that user, through `private.link_or_create_user`.
 * It runs in the caller's transaction and never commits: a refusal after it ran is undone by the caller's rollback or savepoint.
 * The gate is in the database (a migration caller, a platform admin on a suspended workspace, or the operator login); without it the
 * call raises 42501 `link_user_forbidden`. Results and errors carry ids and outcomes only, never a phone, email or name.
 */
export async function linkOrCreateUser(tx: Queryable, ws: string, person: PersonKey): Promise<LinkResult> {
  const key = personKeyFor(person);
  if ('refused' in key) return { outcome: 'refused', reason: key.refused };
  const { rows } = await sql<Row>`select outcome, user_id, matched_by from private.link_or_create_user(${ws}::uuid, ${key.phone}, ${key.email}, ${key.name})`.execute(tx);
  const r = rows[0];
  if (!r) throw new Error('link_or_create_user returned no row');
  if (r.outcome === 'created') return { outcome: 'created', userId: r.user_id! };
  if (r.outcome === 'linked') return { outcome: 'linked', userId: r.user_id!, matchedBy: r.matched_by as 'phone' | 'email' | 'both' };
  return { outcome: 'refused', reason: r.matched_by as RefusedReason };
}

/** One answer per person, in the same order. Sequential: two people may be the same person, and the second must see the first. */
export async function linkOrCreateUsers(tx: Queryable, ws: string, people: PersonKey[]): Promise<LinkResult[]> {
  const out: LinkResult[] = [];
  for (const p of people) out.push(await linkOrCreateUser(tx, ws, p));
  return out;
}
