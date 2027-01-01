// The state a request may carry: what the viewer can use of a view state (pure; no React, no I/O).
import { COLUMN_TYPES, isFilterGroup } from "@wb/types";
import type { ColumnDTO, MyAccessDTO } from "@wb/types";
import { pruneForAccess, type TableUrlWarning, type TableViewState } from "./state.ts";

/** Whether the server can sort by this column type (a hand-edited URL may name one it cannot). */
export function sortableType(type: string): boolean {
  return COLUMN_TYPES.has(type) && COLUMN_TYPES.get(type).storage.sortable;
}

export interface EffectiveState {
  state: TableViewState;
  /** Filter clauses dropped (unknown, deleted or hidden column), whether or not they had a chip. */
  removedFilters: number;
  /** A sort key was dropped (unknown, hidden or unsortable column). */
  removedSort: boolean;
}

/**
 * The access-pruned state: no clause, sort or groupBy on a column the viewer cannot use, and no sort the server would
 * refuse. Everything sent to the server (rows, facets, saved state, saved views) is built from this, never from the
 * raw URL state.
 */
export function effectiveState(state: TableViewState, columns: ColumnDTO[], access: Pick<MyAccessDTO, "columns">): EffectiveState {
  const pruned = pruneForAccess(state, columns, access).state;
  const sorts = pruned.sorts.filter((k) => {
    const col = columns.find((c) => c.key === k.column);
    return !col || sortableType(col.type);
  });
  const final = sorts.length === pruned.sorts.length ? pruned : { ...pruned, sorts };
  return { state: final, removedFilters: countMembers(state.filters) - countMembers(final.filters), removedSort: final.sorts.length < state.sorts.length };
}

/** Clauses in a filter list, group members included (a dropped group counts its members). */
function countMembers(items: TableViewState["filters"]): number {
  return items.reduce((n, i) => n + (isFilterGroup(i) ? i.any.length : 1), 0);
}

/** "1 filter was removed: column not available" (also for a sort, and for parts of the link that could not be read). */
export function removedNotice(e: Pick<EffectiveState, "removedFilters" | "removedSort">, warnings: readonly TableUrlWarning[] = []): string | null {
  const parts: string[] = [];
  if (e.removedFilters > 0) parts.push(`${e.removedFilters} ${e.removedFilters === 1 ? "filter was" : "filters were"} removed: column not available`);
  if (e.removedSort) parts.push("The sort was removed: column not available");
  if (warnings.includes("bad_filters")) parts.push("The filters in this link could not be read");
  if (warnings.includes("bad_sort")) parts.push("The sort in this link could not be read");
  return parts.length > 0 ? parts.join(". ") : null;
}
