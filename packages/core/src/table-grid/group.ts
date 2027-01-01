// Group-by rules (pure: no React, no I/O): which columns can be grouped and the clause that selects one group's rows.
import { COLUMN_TYPES } from "@wb/types";
import type { ColumnDTO, FilterClause, FilterItem, SortSpec } from "@wb/types";

/**
 * Whether a column can be grouped: the list-kind types (select, status, member, link, checkbox, created/updated by).
 * Read from the column type's facet: one value per cell (multi-value cells would put a row in several groups) and a
 * list of known values (free text would make a group per row).
 */
export function groupableType(type: string): boolean {
  if (!COLUMN_TYPES.has(type)) return false;
  const { facet } = COLUMN_TYPES.get(type);
  return facet.supported && !facet.unnest && facet.label !== "raw";
}

/**
 * The extra clause that loads one group's rows: `in [value]` for a listed value, `is_empty` for the "(Empty)" group and
 * `is_true` / `is_false` for a checkbox (which has no `in`).
 */
export function groupClause(column: Pick<ColumnDTO, "key" | "type">, value: string | number | boolean | null): FilterClause {
  if (value === null) return { column: column.key, op: "is_empty" };
  if (typeof value === "boolean") return { column: column.key, op: value ? "is_true" : "is_false" };
  return { column: column.key, op: "in", value: [value] };
}

/** The filters that load one group's rows: the view's, plus the group's clause on top. OR-groups are never edited. */
export function withGroupClause(filters: readonly FilterItem[], clause: FilterClause): FilterItem[] {
  return [...filters, clause];
}

/** Each open group makes its own request, so a list of more groups than this starts with every group closed. */
export const OPEN_GROUPS_LIMIT = 8;

/** The server returns at most this many groups (LIMITS.facetDefault); a full page means there may be more. */
export const GROUP_LIMIT = 200;

/** The groups that start open: all of them when there are at most `OPEN_GROUPS_LIMIT`, otherwise none. */
export function initialOpenGroups(keys: readonly string[]): string[] {
  return keys.length <= OPEN_GROUPS_LIMIT ? [...keys] : [];
}

/**
 * The groups in the order they are shown: the server's (a dropdown's own order of choices), reversed while the list is sorted
 * by the grouped column, descending. An ascending sort, or a sort on another column, leaves the server's order.
 */
export function orderGroups<T>(values: readonly T[], sorts: readonly SortSpec[], columnKey: string): T[] {
  const reversed = sorts.some((s) => s.column === columnKey && s.dir === "desc");
  return reversed ? [...values].reverse() : [...values];
}

/** The row total of a grouped list: the sum of the groups' counts, an estimate when some groups are not shown. */
export function groupedTotal(values: readonly { count: number }[], partial: boolean): { total: number; estimate: boolean } | null {
  if (partial && values.length === 0) return null; // the count timed out: no number is better than "about 0"
  return { total: values.reduce((n, v) => n + v.count, 0), estimate: partial || values.length >= GROUP_LIMIT };
}
