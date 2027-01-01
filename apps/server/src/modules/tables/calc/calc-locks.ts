import type { RuleIssue, TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { readRuleIssues } from '../../rows/row-mapper';
import { rowStatuses } from '../../rows/state-locks';
import { tableRef } from '../ddl/physical';
import { WorkspaceSchemas } from '../workspace-schemas';

// State locks and the calculated columns (Track R Task 50 review, H2/M1): a row whose workflow state locks a calculated column of
// its table, or a column one reads, is FROZEN for the system jobs that write calculated cells without values of their own
// (`calc_recompute`, and `calc_backfill` when it overwrites existing cells): the lock is enforced for writers, a recompute has
// no values for the writer's lock check to see, and it is not a manager. Shared by both consumers.

/** The keys of the columns a recompute would write or compute from: every calculated column and every column one reads. */
function guardedColumns(meta: TableMeta): Set<string> {
  const keys = new Set<string>();
  for (const c of meta.columnsByKey.values()) {
    if (c.calc === null || c.deletedAt !== null) continue;
    keys.add(c.key);
    for (const r of meta.calcReads?.get(c.key) ?? []) keys.add(r);
    for (const src of Object.values(c.calc.inputs ?? {})) if ('column' in src) keys.add(src.column);
    if (c.calc.asOf) keys.add(c.calc.asOf.column);
  }
  return keys;
}

/**
 * The ids of `recs` (raw rows) that are frozen: some bound workflow's current state of the row locks (at any level) a guarded
 * column. One query for the whole chunk, whatever its size and the number of states in it.
 */
export async function frozenRowIds(tx: Transaction<DB>, ws: string, meta: TableMeta, recs: readonly (Record<string, unknown> & { id: string })[]): Promise<Set<string>> {
  const frozen = new Set<string>();
  const guarded = guardedColumns(meta);
  if (meta.table.workflows.length === 0 || guarded.size === 0 || recs.length === 0) return frozen;
  const idToKey = new Map<string, string>();
  for (const c of meta.columnsByKey.values()) idToKey.set(c.id, c.key);
  const stateKeyOf = new Map<string, string>(); // status column key -> workflow id
  for (const b of meta.table.workflows) {
    const k = idToKey.get(b.statusColumnId);
    if (k) stateKeyOf.set(b.workflowId, k);
  }
  const perRow = recs.map((r) => ({ id: r.id, statuses: rowStatuses(meta, r).statuses }));
  const wfs = new Set<string>();
  const states = new Set<string>();
  for (const r of perRow) {
    for (const [wf, col] of stateKeyOf) {
      const st = r.statuses[col];
      if (st != null) {
        wfs.add(wf);
        states.add(st);
      }
    }
  }
  if (wfs.size === 0) return frozen;
  const found = (
    await sql<{ workflowId: string; state: string; columnId: string }>`
      select workflow_id as "workflowId", state_key as state, column_id as "columnId" from public.state_column_locks
      where workspace_id = ${ws}::uuid and workflow_id = any(${[...wfs]}::uuid[]) and state_key = any(${[...states]}::text[])`.execute(tx)
  ).rows;
  const lockedAt = new Set<string>(); // "workflow|state" pairs that lock a guarded column
  for (const l of found) {
    const key = idToKey.get(l.columnId);
    if (key && guarded.has(key)) lockedAt.add(`${l.workflowId}|${l.state}`);
  }
  for (const r of perRow) {
    for (const [wf, col] of stateKeyOf) {
      const st = r.statuses[col];
      if (st != null && lockedAt.has(`${wf}|${st}`)) frozen.add(r.id);
    }
  }
  return frozen;
}

const LOCKED_STALE_MESSAGE = 'This row is locked by its workflow state, so this value was not recomputed and may be out of date';

/**
 * Marks frozen rows stale: a `locked_stale` calc issue on `columnKey` in each one's `_rule_issues` (an earlier one is replaced, the
 * rest are kept). The cells are not touched and the version does not move (system columns are not versioned). The message names
 * no value. The next evaluation of the column on the row (after the lock lifts) replaces the issue.
 */
export async function markLockedStale(
  tx: Transaction<DB>,
  ws: string,
  tableId: string,
  recs: readonly (Record<string, unknown> & { id: string })[],
  columnKey: string,
  rule: { key: string; versionNo: number | null } | null,
): Promise<void> {
  if (recs.length === 0) return;
  // the stored name and version, read now (callers run as wb_app); the update names the table through tableRef and carries its guard
  const stored = (
    await sql<{ physical_name: string; schema_version: string }>`
      select physical_name, schema_version from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx)
  ).rows[0];
  if (!stored) return; // the table is gone: nothing to mark
  const { rel, guard } = tableRef({ id: tableId, schema: await WorkspaceSchemas.of(tx, ws), physicalName: stored.physical_name, schemaVersion: Number(stored.schema_version) });
  const at = new Date().toISOString();
  for (const rec of recs) {
    const existing = readRuleIssues(rec);
    const issue: RuleIssue = { kind: 'calc', key: columnKey, code: 'locked_stale', message: LOCKED_STALE_MESSAGE, ...(rule ? { rule: { key: rule.key, versionNo: rule.versionNo } } : {}), at };
    const mine = existing.find((i) => i.kind === 'calc' && i.key === columnKey && i.code === 'locked_stale');
    if (mine && mine.rule?.key === issue.rule?.key && mine.rule?.versionNo === issue.rule?.versionNo) continue; // already says it
    const next = [...existing.filter((i) => !(i.kind === 'calc' && i.key === columnKey && i.code === 'locked_stale')), issue];
    await sql`update ${rel} set _rule_issues = ${JSON.stringify(next)}::jsonb where ${guard} and id = ${rec.id}::uuid`.execute(tx);
  }
}
