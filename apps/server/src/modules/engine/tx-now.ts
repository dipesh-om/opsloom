import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

const instants = new WeakMap<object, string>();

/**
 * The `now` root of a transaction: Postgres' `now()` (the transaction's start), read once per transaction and
 * remembered, so every template, binding and effect of one transaction sees the same instant (ISO 8601, UTC).
 */
export async function txNow(tx: Transaction<DB>): Promise<string> {
  const known = instants.get(tx);
  if (known !== undefined) return known;
  const { rows } = await sql<{ at: string }>`select to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`.execute(tx);
  const at = rows[0]!.at;
  instants.set(tx, at);
  return at;
}
