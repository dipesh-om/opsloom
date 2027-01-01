/** The table contract shared by `Table` (components/table.tsx) and `DataGrid` (blocks/data-grid), DESIGN.md §4.5-4.6. */
export const COLUMN_MIN_WIDTH = 72;
export const COLUMN_MAX_WIDTH = 480;
/** Default column widths by type, px. */
export const COLUMN_WIDTH_BY_TYPE = { id: 120, text: 200, number: 112, date: 144, status: 128, bool: 80 } as const;
export type ColumnType = keyof typeof COLUMN_WIDTH_BY_TYPE;

/**
 * A column width held to the contract's bounds. A column's own `minWidth` may raise the floor, never lower it, and it wins
 * over the 480 cap (a column that declares a wider minimum keeps it). A non-finite width falls back to the floor.
 */
export function clampColumnWidth(width: number, minWidth = COLUMN_MIN_WIDTH): number {
  const floor = Number.isFinite(minWidth) ? Math.max(minWidth, COLUMN_MIN_WIDTH) : COLUMN_MIN_WIDTH;
  if (!Number.isFinite(width)) return floor;
  return Math.max(floor, Math.min(COLUMN_MAX_WIDTH, Math.round(width)));
}

/** True when an element's text is cut off (single-line truncation): the tooltip is only worth showing then. */
export function isTruncated(el: { scrollWidth: number; clientWidth: number }): boolean {
  return el.scrollWidth > el.clientWidth;
}

/** What TruncatedText offers for a given state: keyboard reach and the tooltip only exist while the text is actually cut off. */
export function truncatedTextAffordances(cut: boolean, focusable: boolean, text: string | undefined): { tabbable: boolean; tooltip: boolean } {
  return { tabbable: cut && focusable, tooltip: cut && Boolean(text) };
}
