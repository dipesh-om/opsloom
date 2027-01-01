/** The canvas header keeps the actions people reach for every time; everything else lives under "More". */
export const ALWAYS_IN_MORE: readonly string[] = ["add-state", "add-transition", "copy", "paste", "history", "export", "save-template", "runs", "sla"];

const ALWAYS_IN_BAR = ["test", "publish", "draft"] as const;
type Bar = (typeof ALWAYS_IN_BAR)[number];

/**
 * 1 stays in the bar at every width; 2 (Validate) stays down to a phone's width and then moves under More, because with Validate
 * and Publish both in a 375px bar the More button is pushed out of view; 3 is under More. An action nobody has placed yet goes
 * under More too. The type follows the id, so a call site with a literal id gets the priority the toolbar item type needs.
 */
export function headerPriority<I extends string>(id: I): I extends Bar ? 1 : I extends "validate" ? 2 : 3 {
  const p = (ALWAYS_IN_BAR as readonly string[]).includes(id) ? 1 : id === "validate" ? 2 : 3;
  return p as I extends Bar ? 1 : I extends "validate" ? 2 : 3;
}

/** Validate collapses under 600px of header (a phone); priority 3 is under More at every measured width (0, not measured yet, collapses nothing). */
export const HEADER_COLLAPSE_BELOW: Record<2 | 3, number> = { 2: 600, 3: Number.POSITIVE_INFINITY };

/** Test is in the bar at every width a sidebar shares the header (768 and up) and from 600 to 767; only on a phone (a header under 600px: the viewport is under 600 as the sidebar is off-canvas) does it move under More, because with the draft button and the version picker the name has no room. Above 600 the header width decides (HEADER_COLLAPSE_BELOW[2]), so `isMobile` (viewport under 768) can set priority 2 without folding it between 600 and 767. */
export function testPriority(isMobile: boolean): 1 | 2 {
  return isMobile ? 2 : 1;
}
