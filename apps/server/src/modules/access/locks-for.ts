// The state column locks of a table's bound workflows (see `WorkflowAccessService`, which re-exports `locksFor`). Its own file so the fact
// loaders (`transition-facts.ts`) can use it without importing the service that imports them.
import { sql, type Transaction } from 'kysely';
import type { TableMeta } from '@wb/types';
import type { DB } from '../../db/schema.generated';

/** A state column lock's effective level plus the state that produced it (Task 13 `explain`: "locked in state <state>"). */
export interface StateLock {
  level: 'read' | 'hidden';
  state: string;
}

/**
 * Pure lock lookup for `table`'s bound workflows at their current states (`statuses`, keyed by status column key):
 * `state_column_locks` per binding, merged "hidden beats read" per column across every binding. No `canManage`
 * bypass and no actor identity — callers add those (see the file header). The one implementation of this rule.
 */
export async function locksFor(tx: Transaction<DB>, ws: string, table: TableMeta, statuses: Record<string, string | null>): Promise<Record<string, StateLock>> {
  const idToKey = new Map<string, string>();
  for (const col of table.columnsByKey.values()) idToKey.set(col.id, col.key);

  const out: Record<string, StateLock> = {};
  for (const binding of table.table.workflows) {
    const colKey = idToKey.get(binding.statusColumnId);
    const state = colKey ? (statuses[colKey] ?? null) : null;
    if (state == null) continue;
    const locks = await sql<{ columnId: string; level: 'read' | 'hidden' }>`
      select column_id as "columnId", level from public.state_column_locks
      where workspace_id = ${ws}::uuid and workflow_id = ${binding.workflowId}::uuid and state_key = ${state}`.execute(tx);
    for (const l of locks.rows) {
      const key = idToKey.get(l.columnId);
      if (!key) continue;
      const prev = out[key];
      if (!prev || (prev.level !== 'hidden' && l.level === 'hidden')) out[key] = { level: l.level, state };
    }
  }
  return out;
}
