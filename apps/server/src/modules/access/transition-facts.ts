// The facts `decideTransition` asks for, loaded from the database. One run at a time for `transitionAccess` (the fire path and
// `available-transitions`), many runs per query for the batched check behind My tasks and Recent runs. Both read the same tables the
// same way; the rule that uses them is in `transition-decision.ts` and nowhere else.
import { sql, type Transaction } from 'kysely';
import type { SqlBool } from 'kysely';
import { calcReadSet } from '../../common/access/column-levels';
import { predicateSql } from '../../common/access/predicate';
import type { ResolvedAccess, TableMeta } from '@wb/types';
import type { DB } from '../../db/schema.generated';
import { tableRef } from '../tables/ddl/physical';
import { locksFor } from './locks-for';
import { scopeRefs } from './scope';
import type { RowFacts } from './transition-decision';

/**
 * Whether the actor can edit, in the row's current state, a column the hub scope reads (directly, or through a calculated column).
 * `access` is the actor's resolved access to the table; `table` is only loaded when the actor can edit at all.
 */
export async function editsScopedColumn(
  tx: Transaction<DB>,
  ws: string,
  access: ResolvedAccess,
  loadTable: () => Promise<TableMeta>,
  hubScope: unknown,
  row: Record<string, unknown> | null,
): Promise<boolean> {
  if (!access.actions.includes('edit') && !access.actions.includes('manage')) return false;
  const table = await loadTable();
  const statuses = statusesOf(table, row);
  const locks = access.canManage ? {} : await locksFor(tx, ws, table, statuses);
  return openToEdit(table, access, locks, hubScope);
}

/** The row's value of every live status column (what the state locks are looked up by). */
export function statusesOf(table: TableMeta, row: Record<string, unknown> | null): Record<string, string | null> {
  const statuses: Record<string, string | null> = {};
  for (const c of table.table.columns) if (c.type === 'status' && c.deletedAt === null) statuses[c.key] = (row?.[c.key] as string | null | undefined) ?? null;
  return statuses;
}

/** The pure half: does the hub scope read a column that `access` lets the actor edit and no state lock closes. */
export function openToEdit(table: TableMeta, access: ResolvedAccess, locks: Record<string, unknown>, hubScope: unknown): boolean {
  const live = new Map(table.table.columns.filter((c) => c.deletedAt === null).map((c) => [c.key, c]));
  const open = (key: string, seen = new Set<string>()): boolean => {
    const c = live.get(key);
    if (!c || seen.has(key)) return false;
    seen.add(key);
    if (c.calc) {
      const reads = table.calcReads ? calcReadSet(c.calc, table.calcReads.get(key)) : null;
      return reads === null ? true : [...reads].some((k) => open(k, seen));
    }
    return access.columns[key] === 'edit' && !locks[key];
  };
  return scopeRefs(hubScope as never).rowVars.some((v) => open(v.replace(/^row\./, '')));
}

/** `true` when an active member is assigned to the run's row for the run's status column (always false for a standalone run). */
export async function loadAssigned(tx: Transaction<DB>, ws: string, run: { tableId: string | null; rowId: string | null; statusColumnId: string | null }, userId: string): Promise<boolean> {
  const assigned = await sql<{ present: number }>`
    select 1 as present from public.row_assignees a
    join public.workspace_members m on m.workspace_id = a.workspace_id and m.user_id = a.user_id and m.status = 'active'
    where a.workspace_id = ${ws}::uuid and a.table_id = ${run.tableId}::uuid and a.row_id = ${run.rowId}::uuid
      and a.status_column_id is not distinct from ${run.statusColumnId}::uuid and a.user_id = ${userId}::uuid`.execute(tx);
  return assigned.rows.length > 0;
}

/** The last `run_history` entry for the named step: `null` when there is none, else its actor (null = performed by the system). */
export async function loadLastFourEyes(tx: Transaction<DB>, ws: string, runId: string, step: string): Promise<{ actorId: string | null } | null> {
  const last = await sql<{ actorId: string | null }>`
    select actor_id as "actorId" from public.run_history
    where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and transition_key = ${step}
    order by created_at desc, id desc limit 1`.execute(tx);
  return last.rows[0] ?? null;
}

// ---------------------------------------------------------------------------------------------------- batch

export interface BatchRun {
  tableId: string;
  rowId: string;
  statusColumnId: string | null;
}

/**
 * The assigned answer for many runs in ONE query: the same join and the same `status_column_id is not distinct from` match as
 * `loadAssigned`, keyed `<tableId>|<rowId>|<statusColumnId or ''>`.
 */
export async function loadAssignedMany(tx: Transaction<DB>, ws: string, userId: string, runs: readonly BatchRun[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (runs.length === 0) return out;
  const rows = await sql<{ tableId: string; rowId: string; statusColumnId: string | null }>`
    select a.table_id as "tableId", a.row_id as "rowId", a.status_column_id as "statusColumnId" from public.row_assignees a
    join public.workspace_members m on m.workspace_id = a.workspace_id and m.user_id = a.user_id and m.status = 'active'
    where a.workspace_id = ${ws}::uuid and a.user_id = ${userId}::uuid and a.row_id = any(${[...new Set(runs.map((r) => r.rowId))]}::uuid[])`.execute(tx);
  for (const r of rows.rows) out.add(assignedKey(r));
  return out;
}

export function assignedKey(r: BatchRun): string {
  return `${r.tableId}|${r.rowId}|${r.statusColumnId ?? ''}`;
}

/**
 * The last entry per (run, step) for many runs in ONE query, ordered like `loadLastFourEyes` (`created_at desc, id desc`), keyed
 * `<runId>|<step>`. A pair with no entry is absent.
 */
export async function loadLastFourEyesMany(tx: Transaction<DB>, ws: string, pairs: readonly { runId: string; step: string }[]): Promise<Map<string, { actorId: string | null }>> {
  const out = new Map<string, { actorId: string | null }>();
  if (pairs.length === 0) return out;
  const rows = await sql<{ runId: string; step: string; actorId: string | null }>`
    select distinct on (run_id, transition_key) run_id as "runId", transition_key as "step", actor_id as "actorId" from public.run_history
    where workspace_id = ${ws}::uuid and run_id = any(${[...new Set(pairs.map((p) => p.runId))]}::uuid[]) and transition_key = any(${[...new Set(pairs.map((p) => p.step))]}::text[])
    order by run_id, transition_key, created_at desc, id desc`.execute(tx);
  for (const r of rows.rows) out.set(`${r.runId}|${r.step}`, { actorId: r.actorId });
  return out;
}

/**
 * One table's rows by id in ONE query: the stored record (what `selectRowById` returns), the creator, and whether the row is inside the
 * reader's `view` and `edit` scope. A row that is not there is absent. The flags are `rowMatches`'s own test (`actions.includes(action)`
 * and the action's predicate) evaluated per row instead of per call.
 */
export async function loadRowsWithFlags(
  tx: Transaction<DB>,
  table: TableMeta,
  access: ResolvedAccess,
  rowIds: readonly string[],
): Promise<Map<string, { rec: Record<string, unknown>; facts: RowFacts }>> {
  const out = new Map<string, { rec: Record<string, unknown>; facts: RowFacts }>();
  if (rowIds.length === 0) return out;
  const { rel, guard } = tableRef(table);
  const flag = (action: 'view' | 'edit') => {
    if (!access.actions.includes(action)) return sql<SqlBool>`false`;
    const pred = access.rowPredicate[action] ?? null;
    return pred ? predicateSql(pred) : sql<SqlBool>`true`;
  };
  const res = await sql<Record<string, unknown>>`
    select "r".*, (${flag('view')}) as "__wb_view", (${flag('edit')}) as "__wb_edit" from ${rel} as "r"
    where ${guard} and "r"."id" = any(${[...new Set(rowIds)]}::uuid[])`.execute(tx);
  for (const r of res.rows) {
    const { __wb_view: view, __wb_edit: edit, ...rec } = r;
    out.set(rec.id as string, { rec, facts: { viewable: view === true, editable: edit === true, createdBy: (rec.created_by as string | null | undefined) ?? null } });
  }
  return out;
}
