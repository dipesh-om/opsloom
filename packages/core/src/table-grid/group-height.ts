/**
 * Whether a group's rows scroll up and down: they do when there is a next page to load, or when they are taller than `max`.
 * Decided from the row count and the row height alone (never from what the browser laid out), so a scrollbar appearing cannot change the decision.
 */
export function groupScrolls({ loaded, hasNextPage, rowHeight, max }: { loaded: number; hasNextPage: boolean; rowHeight: number; max: number }): boolean {
  return hasNextPage || loaded * rowHeight > max;
}

/**
 * The height of one expanded group's box: its rows (at the grid's REAL row height, which is taller on a touch screen) plus the border, up to `max`,
 * plus room for the sideways scrollbar (`bar`: the classic scrollbar's size, 0 on overlay scrollbars), always, so that bar never hides a row and
 * never makes an up-and-down bar appear. A group with a next page is always `max`, so scrolling to its end loads the next page.
 */
export function groupBoxHeight({ loaded, hasNextPage, rowHeight, max, bar = 0 }: { loaded: number; hasNextPage: boolean; rowHeight: number; max: number; bar?: number }): number {
  // a group that does not scroll is as tall as its rows plus the border even when that passes `max` by the border (12 rows of 32: 386), so no row is clipped
  const own = groupScrolls({ loaded, hasNextPage, rowHeight, max }) ? max : Math.max(loaded, 1) * rowHeight + 2;
  return own + bar;
}

/**
 * What a grid leaves free on the right so every grid has the same inner width: the classic scrollbar's width, unless the grid has an up-and-down
 * bar of its own (which takes that width itself). The header strip has none.
 */
export const barRoom = (bar: number, scrolls = false): number => (scrolls ? 0 : bar);
