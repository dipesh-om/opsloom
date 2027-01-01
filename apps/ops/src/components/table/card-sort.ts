// The phone card view's sort: one field and a direction (pure; no React, no I/O).
import type { ColumnDTO, MyAccessDTO, SortSpec } from "@wb/types";
import { sortableType } from "@wb/core/table-grid/effective";
import { shownColumns } from "@wb/core/table-grid/list-chrome";

/** The columns a card sort offers: the ones this viewer may see and the server can sort by (the grid's Sort menu uses the same rule). */
export function cardSortOptions(columns: readonly ColumnDTO[], access: Pick<MyAccessDTO, "columns"> | undefined): ColumnDTO[] {
  return shownColumns(columns, access).filter((c) => sortableType(c.type));
}

/** What the closed Sort button says: "Sort", or the first key's field and direction. */
export function cardSortLabel(sorts: readonly SortSpec[], columns: readonly ColumnDTO[]): string {
  const first = sorts[0];
  if (!first) return "Sort";
  const label = columns.find((c) => c.key === first.column)?.label ?? first.column;
  return `Sort: ${label}, ${first.dir === "desc" ? "descending" : "ascending"}`;
}

export interface CardSortView {
  /** The first key's column, or null for the default order. */
  column: string | null;
  dir: SortSpec["dir"];
  /** Keys after the first (set on a wider screen). */
  more: number;
}

export function cardSortView(sorts: readonly SortSpec[]): CardSortView {
  const first = sorts[0];
  return { column: first?.column ?? null, dir: first?.dir ?? "asc", more: Math.max(0, sorts.length - 1) };
}

/** Choosing a field replaces every key; the first key's direction is kept. `null` is "None" (the default order). */
export function chooseSortField(sorts: readonly SortSpec[], column: string | null): SortSpec[] {
  if (column === null) return [];
  return [{ column, dir: sorts[0]?.dir ?? "asc" }];
}

/** Flips the first key; keys after it are left as they were. */
export function chooseSortDirection(sorts: readonly SortSpec[], dir: SortSpec["dir"]): SortSpec[] {
  const [first, ...rest] = sorts;
  return first ? [{ ...first, dir }, ...rest] : [];
}

export function extraKeysNote(more: number): string | null {
  return more > 0 ? `and ${more} more, set on a wider screen` : null;
}
