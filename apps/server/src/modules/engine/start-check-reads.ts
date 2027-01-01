import type { NamedCheck } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/** The audit `transitionKey` of the workflow-read use of a workflow's start checks (they belong to no transition). */
export const START_READ_AS_KEY = '$start';

/**
 * The table keys a workflow's start checks read AS THE WORKFLOW (`BindingEnv.readAsOwnBindings`): what their Functions' own
 * `lookup`/`query` (`table`) and `schema` (`tables`) bindings name. A `row` binding is the run's row and stays actor-read.
 */
export function startCheckReadKeys(checks: readonly NamedCheck[]): string[] {
  const keys = new Set<string>();
  for (const c of checks) {
    for (const b of c.function?.bindings ?? []) {
      if ((b.kind === 'lookup' || b.kind === 'query') && b.table) keys.add(b.table);
      if (b.kind === 'schema') for (const k of b.tables ?? []) keys.add(k);
    }
  }
  return [...keys];
}

/** The ids of those tables in the workspace (unknown or archived keys read nothing at run time either). */
export async function tableIdsOfKeys(tx: Transaction<DB>, ws: string, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const rows = await sql<{ id: string }>`
    select id from public.data_tables
    where workspace_id = ${ws}::uuid and archived_at is null and key = any(${keys}::text[])`.execute(tx);
  return rows.rows.map((r) => r.id).sort();
}

/** Whether the tables read now are exactly those `manage` was checked on (order and duplicates aside). */
export function sameReadTables(now: readonly string[], checked: readonly string[]): boolean {
  const before = new Set(checked);
  const after = new Set(now);
  return after.size === before.size && [...after].every((id) => before.has(id));
}

/** The first of `ids` that is not `boundTableId` and that the caller cannot manage; the bound table is left out (a residual of ACCESS-LOCK-HIDDEN-FUNCTION-CHECK-OTHER-TABLE-MESSAGE). */
export async function anyUnmanagedOther(ids: readonly string[], boundTableId: string | null, canManage: (tableId: string) => Promise<boolean>): Promise<boolean> {
  for (const id of ids) if (id !== boundTableId && !(await canManage(id))) return true;
  return false;
}

/**
 * Whether a function check reads a table OTHER than the bound one (`startCheckReadKeys`: its own lookup/query/schema bindings, read as the workflow under
 * `readAsOwnBindings`) on which the caller lacks `manage`: the function's failure message may quote a cell that table hides from the caller, so the check's own static
 * message is shown instead (ACCESS-LOCK-HIDDEN-FUNCTION-CHECK-OTHER-TABLE-MESSAGE). Per table, as wb#934: manage on the table exempts; owner/admin only through a grant.
 * A non-user actor (automatic or event start, automatic transition) holds no grant, so it always gets the static message (fails safe).
 */
export async function readsUnmanagedOtherTable(
  tx: Transaction<DB>,
  canManage: (tableId: string) => Promise<boolean>,
  ws: string,
  checks: readonly NamedCheck[],
  boundTableId: string | null,
): Promise<boolean> {
  return anyUnmanagedOther(await tableIdsOfKeys(tx, ws, startCheckReadKeys(checks.filter((c) => c.function))), boundTableId, canManage);
}
