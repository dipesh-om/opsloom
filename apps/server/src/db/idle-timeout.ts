// The config plan, apply and export transactions may sit idle longer than the pool's 10 s guard while the server works on a very large package between two queries.
// `CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS` raises `idle_in_transaction_session_timeout` for THOSE transactions only (`set local`, like workspace-move/import.ts);
// every other transaction keeps the pool's 10 s. Unset: nothing is set and nothing changes.
import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.generated';

export const MIN_IDLE_IN_TRANSACTION_TIMEOUT_MS = 1_000;
export const MAX_IDLE_IN_TRANSACTION_TIMEOUT_MS = 300_000;
const NAME = 'CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS';

/** The value for `set local idle_in_transaction_session_timeout`: null when `raw` is unset or empty (no override), `<n>ms` for an integer from 1000 to 300000, else an error. */
export function configIdleTimeout(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < MIN_IDLE_IN_TRANSACTION_TIMEOUT_MS || n > MAX_IDLE_IN_TRANSACTION_TIMEOUT_MS) {
    throw new Error(`${NAME} must be an integer from ${MIN_IDLE_IN_TRANSACTION_TIMEOUT_MS} to ${MAX_IDLE_IN_TRANSACTION_TIMEOUT_MS} (ms)`);
  }
  return `${n}ms`;
}

let cached: string | null | undefined;
/** Read at the first use, not at import: `main.ts` loads `apps/server/.env` after the modules are imported (the env schema has validated the value at start by then). */
function configIdleTimeoutNow(): string | null {
  if (cached === undefined) cached = configIdleTimeout(process.env.CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS);
  return cached;
}

/** Inside a config plan, apply or export transaction: raises this transaction's idle limit when the setting is there; does nothing (no statement) when it is not. */
export async function raiseConfigIdleTimeout(tx: Transaction<DB>): Promise<void> {
  const v = configIdleTimeoutNow();
  if (v !== null) await sql`select set_config('idle_in_transaction_session_timeout', ${v}, true)`.execute(tx);
}
