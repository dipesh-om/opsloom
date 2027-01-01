import type { TableMeta } from '@wb/types';
import type { RowStatuses } from '../../common/access/row-access.port';

// Task 12: the input `RowWriter` passes to `ROW_ACCESS.lockedColumns` (K's `AccessService` → `WorkflowAccessService`,
// which reads `public.state_column_locks` via `locksFor` and returns `{}` when `canManage`, decision C9/O-5).

/** Builds the `RowStatuses` a caller passes to `lockedColumns` from a raw row record (or `null` for a not-yet-existing
 * row, e.g. before an insert — every status reads as unset, so no lock can match). */
export function rowStatuses(meta: TableMeta, rec: Record<string, unknown> | null): RowStatuses {
  const statuses: Record<string, string | null> = {};
  for (const wf of meta.table.workflows) {
    const col = [...meta.columnsByKey.values()].find((c) => c.id === wf.statusColumnId);
    if (!col) continue;
    const raw = rec ? rec[col.physicalName] : null;
    statuses[col.key] = raw == null ? null : String(raw);
  }
  return { statuses };
}
