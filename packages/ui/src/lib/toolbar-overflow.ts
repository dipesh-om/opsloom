export type ToolbarPriority = 1 | 2 | 3;

/** Toolbar widths (px) below which an item of that priority moves into the More menu. Priority 1 never collapses. */
export const TOOLBAR_COLLAPSE_BELOW: Record<2 | 3, number> = { 2: 720, 3: 600 };

/** Under this toolbar width (px) the search narrows from 160 to 112 so the priority-1 items and the count fit (a phone in landscape, ~540). */
export const TOOLBAR_NARROW_BELOW = 600;

/** Under this toolbar width (px) the toolbar wraps onto more rows (search on its own row, the items and the count below) instead of scrolling its items sideways: a phone in portrait. */
export const TOOLBAR_PHONE_BELOW = 480;

/**
 * Ids of the items that sit in the "More" menu at `width` (DESIGN.md §4.7): priority 2 collapses under 720px of toolbar,
 * priority 3 under 600px (a toolbar is narrower than the window by the sidebar, so these are the 1024 / 768 window tiers).
 * `width` of 0 or less means "not measured yet": nothing collapses, so the first paint on desktop does not flash a menu.
 */
export function collapsedIds(items: ReadonlyArray<{ id: string; priority: ToolbarPriority }>, width: number, below = TOOLBAR_COLLAPSE_BELOW): string[] {
  if (width <= 0) return [];
  return items.filter((i) => i.priority !== 1 && width < below[i.priority]).map((i) => i.id);
}

/** Splits items into those that stay in the bar and those in the More menu at `width`, keeping their order. */
export function partitionToolbarItems<T extends { id: string; priority: ToolbarPriority }>(items: ReadonlyArray<T>, width: number, below = TOOLBAR_COLLAPSE_BELOW): { inBar: T[]; inMenu: T[] } {
  const collapsed = new Set(collapsedIds(items, width, below));
  return { inBar: items.filter((i) => !collapsed.has(i.id)), inMenu: items.filter((i) => collapsed.has(i.id)) };
}
