// What the list shows around its rows (pure; no React, no I/O).
import type { ColumnDTO, MyAccessDTO } from "@wb/types";

/** The columns that exist (not deleted). */
export function liveColumns(columns: readonly ColumnDTO[]): ColumnDTO[] {
  return columns.filter((c) => c.deletedAt === null);
}

/**
 * The columns this viewer may see: all of them minus the ones their access hides. Everything the list offers (the grid, the
 * Columns chooser, the card view and its sort) starts from this list. No access yet shows nothing.
 */
export function shownColumns(columns: readonly ColumnDTO[], access: Pick<MyAccessDTO, "columns"> | undefined): ColumnDTO[] {
  return access ? columns.filter((c) => access.columns[c.key] !== "hidden") : [];
}

/** While rows are selected the bulk bar takes the toolbar's place and the toolbar is hidden (it stays mounted: its state is kept). */
export function toolbarHidden(selectedCount: number): boolean {
  return selectedCount > 0;
}
