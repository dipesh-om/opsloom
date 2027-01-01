import { flattenClauses, type AccessLevel, type ColumnLayout, type FilterItem, type SortSpec, type TableMeta } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { isVisible } from '../../rows/query/access-scope';
import { assertSortable, validateClauses } from '../../rows/query/params';
import { predicateOf } from '../../rows/query/predicate-columns';

/** The view-shaped parts of a saved view or a user's table state that name columns. */
export interface StaleParts {
  filters: FilterItem[];
  sorts: SortSpec[];
  columns: ColumnLayout[];
  groupBy: string | null;
}

/**
 * Drops what no longer applies to `access`'s reader (Review Focus 4, "stale column references"): a filter clause, each
 * sort key, a layout entry or the group-by naming a column that was deleted or is hidden for the reader is removed, so a
 * saved view or user state still loads (never a 422 on every page load). Saving such a clause stays refused
 * (`validateClauses` in the writers). Shared by saved views (Task 13) and user state (Task 14); pure.
 *
 * A clause (or a whole OR-group, if any member) is dropped when it names a missing or hidden column; a key absent from `access.columns` counts as hidden
 * (fail closed, as in `params.ts`). Other failures are not "stale" and are kept: only unknown_column / hidden_column
 * are the ones the reader can outlive.
 */
export function pruneStale(meta: TableMeta, access: { columns: Record<string, AccessLevel>; predicateColumns?: Record<string, AccessLevel> }, parts: StaleParts): StaleParts & { removed: number } {
  // SLH-E2: a filter, a sort and the group-by are predicates, so a column some state hides goes with them for a member (a
  // manager keeps them); the layout only shows cells, which the per-row drop already handles.
  const predicates = predicateOf(access);
  const visibleIn = (columns: Record<string, AccessLevel>) => (key: string): boolean => {
    const c = meta.columnsByKey.get(key);
    return !!c && !c.deletedAt && isVisible(columns, key);
  };
  const visible = visibleIn(predicates);
  const shown = visibleIn(access.columns);
  const stale = (fn: () => void): boolean => {
    try {
      fn();
      return false;
    } catch (e) {
      if (e instanceof PlatformError && (e.code === 'unknown_column' || e.code === 'hidden_column')) return true;
      return false;
    }
  };
  const keepItem = (item: FilterItem): boolean =>
    // Visibility is checked on every member independently of op/value validity, so an invalid member can never mask a hidden one.
    !flattenClauses([item]).some(({ clause }) => !visible(clause.column)) && !stale(() => validateClauses(meta, [item], predicates));
  const filters = parts.filters.filter(keepItem);
  const droppedClauses = flattenClauses(parts.filters.filter((i) => !keepItem(i))).length;
  // each stale or hidden key goes alone and the others stay; none left means the default sort applies
  const sorts = parts.sorts.filter((s) => !stale(() => assertSortable(meta, s, predicates)));
  return {
    // a group with any stale or hidden member goes whole (dropping one member of an OR would narrow, not widen)
    filters,
    sorts,
    columns: parts.columns.filter((entry) => shown(entry.key)),
    groupBy: parts.groupBy !== null && visible(parts.groupBy) && meta.columnsByKey.get(parts.groupBy)?.type !== 'sensitive' ? parts.groupBy : null,
    /** Dropped clauses (every member of a dropped group counts) plus each dropped sort key. */
    removed: droppedClauses + (parts.sorts.length - sorts.length),
  };
}
