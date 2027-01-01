import type { EffectiveAccess, MaskSpec, ResolvedAccess, TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isVisible, maskedColumnsAfterLocks } from '../../common/access/column-levels';
import { predicateSql } from '../../common/access/predicate';
import type { DB } from '../../db/schema.generated';
import { locksFor } from '../access/workflow-access.service';
import { tableRef } from '../tables/ddl/physical';
import { rowStatuses } from './state-locks';

// CE-A3 A3.1b: the one place a row read decides which masked columns it may render. A path opts in by calling
// `masksForRows`; a path that does not stays closed (the masked column is absent, as hidden).

/**
 * Keys a masking read must fetch beyond the visible columns: the masked columns themselves and the status columns of the
 * table's workflows (a state lock may hide a masked column per row, and the status column can itself be hidden from the
 * reader). Empty when the reader has no masks.
 */
export function maskReadKeys(table: TableMeta, access: Pick<EffectiveAccess, 'maskedColumns'>): string[] {
  const masked = Object.keys(access.maskedColumns ?? {});
  if (masked.length === 0) return [];
  const statusIds = new Set(table.table.workflows.map((w) => w.statusColumnId));
  const status = [...table.columnsByKey.values()].filter((c) => statusIds.has(c.id) && !c.deletedAt).map((c) => c.key);
  return [...new Set([...masked, ...status])];
}

/** The table's workflow status columns: what a read must fetch to know each row's state locks (`lockedForRows`). */
export function lockReadKeys(table: TableMeta): string[] {
  const statusIds = new Set(table.table.workflows.map((w) => w.statusColumnId));
  return [...table.columnsByKey.values()].filter((c) => statusIds.has(c.id) && !c.deletedAt).map((c) => c.key);
}

/**
 * Per row id, the columns the reader could edit (`edit` action and level) that the row's current workflow state locks
 * (`read` or `hidden`), so a client shows them read-only before a save is refused with `state_locked`. It must tell the
 * reader nothing they cannot already see: locks are looked up only from the status columns the reader can see (a hidden
 * status column counts as unset, so it can lock nothing here), and only for rows inside the reader's `edit` scope (a row
 * they may not edit has no editor to warn about). Same exemption as the write for a reader holding `manage`. A row with
 * none gets no entry. `recs` must carry the status columns (`lockReadKeys`).
 */
export async function lockedForRows(
  tx: Transaction<DB>,
  table: TableMeta,
  access: Pick<ResolvedAccess, 'columns' | 'actions' | 'canManage' | 'rowPredicate'>,
  recs: readonly Record<string, unknown>[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (access.canManage || access.actions.includes('manage') || !access.actions.includes('edit') || table.table.workflows.length === 0 || recs.length === 0) return out;
  const editable = await rowsInEditScope(tx, table, access, recs);
  const cache = new Map<string, string[]>();
  for (const rec of recs) {
    if (!editable.has(String(rec.id))) continue;
    const { statuses } = rowStatuses(table, rec);
    // a status column the reader cannot see must not reveal the row's state through what it locks
    const seen = Object.fromEntries(Object.entries(statuses).map(([key, v]) => [key, isVisible(access.columns, key) ? v : null]));
    const k = JSON.stringify(seen);
    let keys = cache.get(k);
    if (!keys) {
      const locks = await locksFor(tx, table.table.workspaceId, table, seen);
      keys = Object.keys(locks).filter((key) => access.columns[key] === 'edit');
      cache.set(k, keys);
    }
    if (keys.length > 0) out.set(String(rec.id), keys);
  }
  return out;
}

/** The ids among `recs` inside the reader's `edit` row scope (all of them when the scope is unrestricted): one query. */
async function rowsInEditScope(tx: Transaction<DB>, table: TableMeta, access: Pick<ResolvedAccess, 'rowPredicate'>, recs: readonly Record<string, unknown>[]): Promise<Set<string>> {
  const ids = recs.map((r) => String(r.id));
  const pred = access.rowPredicate.edit ?? null;
  if (!pred) return new Set(ids);
  const { rel, guard } = tableRef(table);
  const rows = await sql<{ id: string }>`select r.id::text as id from ${rel} as r where r.id = any(${ids}::uuid[]) and (${predicateSql(pred)}) and ${guard}`.execute(tx);
  return new Set(rows.rows.map((r) => r.id));
}

/**
 * The masks to render per row id: `access.maskedColumns` after the row's state locks (`maskedColumnsAfterLocks`, so a row
 * whose state hides a column shows no mask for it). `canManage` readers are not subject to locks (as `lockedColumns`).
 * A row with no masks gets no entry. `recs` must carry the status columns (`maskReadKeys`).
 */
export async function masksForRows(
  tx: Transaction<DB>,
  table: TableMeta,
  access: Pick<EffectiveAccess, 'maskedColumns' | 'canManage'>,
  recs: readonly Record<string, unknown>[],
): Promise<Map<string, Record<string, MaskSpec>>> {
  const out = new Map<string, Record<string, MaskSpec>>();
  const base = access.maskedColumns;
  if (!base || Object.keys(base).length === 0) return out;
  const lockCache = new Map<string, Record<string, 'read' | 'hidden'>>();
  for (const rec of recs) {
    let locks: Record<string, 'read' | 'hidden'> = {};
    if (!access.canManage && table.table.workflows.length > 0) {
      const { statuses } = rowStatuses(table, rec);
      const k = JSON.stringify(statuses);
      let hit = lockCache.get(k);
      if (!hit) {
        hit = Object.fromEntries(Object.entries(await locksFor(tx, table.table.workspaceId, table, statuses)).map(([key, l]) => [key, l.level]));
        lockCache.set(k, hit);
      }
      locks = hit;
    }
    const masks = maskedColumnsAfterLocks(base, locks);
    if (Object.keys(masks).length > 0) out.set(String(rec.id), masks);
  }
  return out;
}
