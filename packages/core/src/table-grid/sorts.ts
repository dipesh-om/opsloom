// Sort-list edits for the grid header (shift-click) and the Sort menu (pure: no React, no I/O).
import { isValidSortList, LIMITS } from "@wb/types";
import type { SortSpec } from "@wb/types";

export const MAX_SORT_KEYS = LIMITS.maxSortKeys;
export const SORT_LIMIT_HINT = `Sort by up to ${MAX_SORT_KEYS} columns. Remove one to add another.`;

export interface GridSortKey {
  id: string;
  desc: boolean;
}

export const sortsToGrid = (sorts: readonly SortSpec[]): GridSortKey[] => sorts.map((s) => ({ id: s.column, desc: s.dir === "desc" }));

export const ROW_NO_HINT = "Row number is always the last sort key.";

export interface SortEdit {
  sorts: SortSpec[];
  /** The edit was refused; `message` says why. */
  hint: boolean;
  message?: string;
}

const refused = (current: readonly SortSpec[], message: string): SortEdit => ({ sorts: [...current], hint: true, message });

/**
 * The sort list after the grid header reported `next` (a plain click gives one key, a shift-click the old keys plus
 * the clicked one, in the grid's own order). Existing keys keep their place with the reported direction (or drop out
 * when cycled off); only a new key is appended. A 4th key or a row_no that is not last is refused with a hint.
 */
export function applyGridSorting(current: readonly SortSpec[], next: readonly GridSortKey[]): SortEdit {
  const dirOf = new Map(next.map((k) => [k.id, k.desc ? ("desc" as const) : ("asc" as const)]));
  const have = new Set(current.map((s) => s.column));
  const added = next.filter((k) => !have.has(k.id));
  const keepsAll = current.every((s) => dirOf.has(s.column));
  // A plain click on a column outside the list replaces it; otherwise the list is rebuilt in its current order.
  const sorts: SortSpec[] =
    added.length > 0 && !keepsAll
      ? next.map((k) => ({ column: k.id, dir: dirOf.get(k.id)! }))
      : [
          ...current.filter((s) => dirOf.has(s.column)).map((s): SortSpec => ({ column: s.column, dir: dirOf.get(s.column)! })),
          ...added.map((k): SortSpec => ({ column: k.id, dir: dirOf.get(k.id)! })),
        ];
  if (sorts.length > MAX_SORT_KEYS) return refused(current, SORT_LIMIT_HINT);
  if (!isValidSortList(sorts)) return refused(current, ROW_NO_HINT);
  return { sorts, hint: false };
}

const keep = (sorts: readonly SortSpec[], next: SortSpec[]): SortSpec[] => (isValidSortList(next) ? next : [...sorts]);

/** Moves the key at `from` to `to`; the directions travel with their keys. */
export function moveSort(sorts: readonly SortSpec[], from: number, to: number): SortSpec[] {
  if (from === to || from < 0 || to < 0 || from >= sorts.length || to >= sorts.length) return [...sorts];
  const next = [...sorts];
  const [k] = next.splice(from, 1);
  next.splice(to, 0, k!);
  return keep(sorts, next);
}

export function setSortDir(sorts: readonly SortSpec[], i: number, dir: "asc" | "desc"): SortSpec[] {
  return sorts.map((s, j) => (j === i ? { ...s, dir } : s));
}

export function removeSortAt(sorts: readonly SortSpec[], i: number): SortSpec[] {
  return sorts.filter((_, j) => j !== i);
}

/** Adds a key (ascending) when there is room and the column is not already a key. */
export function addSort(sorts: readonly SortSpec[], column: string): SortEdit {
  if (sorts.some((s) => s.column === column)) return { sorts: [...sorts], hint: false };
  if (sorts.length >= MAX_SORT_KEYS) return refused(sorts, SORT_LIMIT_HINT);
  const next = [...sorts, { column, dir: "asc" as const }];
  return isValidSortList(next) ? { sorts: next, hint: false } : refused(sorts, ROW_NO_HINT);
}

export const SPEED_UP_HINT = "Ask a builder to speed up this sort";

/**
 * The views-menu hint for a shared view sorted by 2+ keys. `canSpeedUp` is the caller's whole condition (the viewer is
 * a builder, the table is above 100,000 rows and the sort has no index); this build has no sort indexes, so it
 * defaults to false and nothing is requested from the API.
 */
export function showSpeedUpHint(i: { canSpeedUp?: boolean; scope: "personal" | "shared" | null; sortKeys: number }): boolean {
  return i.canSpeedUp === true && i.scope === "shared" && i.sortKeys >= 2;
}
