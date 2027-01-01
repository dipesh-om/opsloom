// people.json: the only file of an export that holds a personal value. One entry per person the copied rows refer to (members, owner and every
// user id at a user place), keyed by the source user id.
import { isPhoneEmail } from '../../modules/identity/phone';

export interface Person {
  id: string;
  phone: string | null;
  email: string | null;
}

/** The rows `identity.users` gives for the ids (a deleted user has no row, so no entry). */
export const PEOPLE_SQL = `select id::text as id, email::text as email, phone_number from identity.users where id = any($1::uuid[]) order by id`;

/**
 * One person from a user row. A phone-only person's email is the stand-in address the platform made from the number (never a real address):
 * it is written as phone only, so the target creates a phone-only person and no one is mailed at it.
 */
export function personOf(row: { id: string; email: string | null; phone_number: string | null }): Person {
  const standIn = row.email !== null && isPhoneEmail(row.email);
  const fromEmail = standIn ? `+${row.email!.slice(1, row.email!.indexOf('@'))}` : null;
  return { id: row.id.toLowerCase(), phone: row.phone_number ?? fromEmail, email: standIn ? null : row.email };
}
