// Pure rules of the count-pills strip (CE-O5; no React, no network), pinned by unit tests. A pill is one value of a
// status or select column; choosing it sets one `in` clause on that column, and each pill's count is what the list
// would show with that pill chosen.
import type { ColumnDTO, CountPills, EffectiveAccess, FacetResult, FilterClause, FilterItem } from "@wb/types";
import { isFilterGroup } from "@wb/types";

/** The configured column when it is a live status or single-select column the caller can see, else null (no strip). */
export function pillsColumn(setting: CountPills | undefined, columns: readonly ColumnDTO[], access: Pick<EffectiveAccess, "columns">): ColumnDTO | null {
  if (!setting) return null;
  const col = columns.find((c) => c.key === setting.column);
  if (!col || col.deletedAt !== null) return null;
  if (col.type !== "status" && col.type !== "single_select") return null;
  return access.columns[col.key] === "hidden" ? null : col;
}

/** The clause choosing a pill: a value, or the empty bucket (`null`). */
export function pillClause(columnKey: string, value: string | number | boolean | null): FilterClause {
  return value === null ? { column: columnKey, op: "is_empty" } : { column: columnKey, op: "in", value: [value] };
}

const isOwn = (item: FilterItem, key: string): item is FilterClause => !isFilterGroup(item) && item.column === key;

/** The filters without the pill column's own top-level clauses (an OR-group is the user's own filter and stays). */
export const withoutColumn = (filters: readonly FilterItem[], key: string): FilterItem[] => filters.filter((f) => !isOwn(f, key));

/** The chosen pill: the one clause a pill sets and nothing else on the column. `undefined` = none (the "All" pill). */
export function activePill(filters: readonly FilterItem[], key: string): { value: string | number | boolean | null } | undefined {
  const own = filters.filter((f): f is FilterClause => isOwn(f, key));
  const only = own.length === 1 ? own[0]! : undefined;
  if (!only) return undefined;
  if (only.op === "is_empty") return { value: null };
  if (only.op === "in" && Array.isArray(only.value) && only.value.length === 1) return { value: only.value[0] as string | number | boolean };
  return undefined;
}

/** A click: choose the pill, or clear it when it is the chosen one. The user's other filters are kept. */
export function togglePill(filters: readonly FilterItem[], key: string, value: string | number | boolean | null): FilterItem[] {
  const chosen = activePill(filters, key);
  const rest = withoutColumn(filters, key);
  return chosen && chosen.value === value ? rest : [...rest, pillClause(key, value)];
}

export interface PillItem {
  value: string | number | boolean | null;
  label: string;
  count: number;
}

/** What a strip has shown for one table and column: the pills it keeps and the digits its widest count had. */
export interface SeenPills {
  key: string;
  pills: PillItem[];
  digits: number;
}

export const noSeenPills = (key: string): SeenPills => ({ key, pills: [], digits: 1 });

/**
 * The next `SeenPills` after a group-counts answer (a pure step; the strip holds the result in state). Every pill shown
 * so far stays, so a search that makes the server leave a value out does not let the strip wrap onto one line less and
 * move the toolbar below it: the pill keeps its place with a count of 0, or its last count when the answer is `partial`
 * (a timed-out answer has no values: that is not "none match"). New values go in the SERVER's order, each right after
 * the value before it in the answer. Every count keeps the width (in digits) of the widest one shown. A different
 * `key` (table or column) starts over. Returns `prev` itself when nothing changed.
 */
export function nextSeen(prev: SeenPills, key: string, now: { pills: PillItem[]; total: number; partial: boolean }): SeenPills {
  const base = prev.key === key ? prev : noSeenPills(key);
  const latest = new Map(now.pills.map((p) => [p.value, p]));
  const pills = base.pills.map((p) => latest.get(p.value) ?? (now.partial ? p : { ...p, count: 0 }));
  now.pills.forEach((p, i) => {
    if (pills.some((q) => q.value === p.value)) return;
    pills.splice(i === 0 ? 0 : pills.findIndex((q) => q.value === now.pills[i - 1]!.value) + 1, 0, p);
  });
  const digits = Math.max(base.digits, ...[now.total, ...pills.map((p) => p.count)].map((n) => String(n).length));
  const same = base === prev && digits === prev.digits && pills.length === prev.pills.length && pills.every((p, i) => p.value === prev.pills[i]!.value && p.count === prev.pills[i]!.count && p.label === prev.pills[i]!.label);
  return same ? prev : { key, pills, digits };
}

/** The pills of a group-counts answer, in the server's order (an option's position), and the total behind "All". */
export function pillItems(result: FacetResult): { pills: PillItem[]; total: number; partial: boolean } {
  const pills = result.values.map((v) => ({ value: v.value, label: v.value === null ? "No value" : v.label, count: Math.max(0, v.count) }));
  return { pills, total: pills.reduce((n, p) => n + p.count, 0), partial: result.partial };
}
