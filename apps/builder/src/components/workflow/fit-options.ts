/** The smallest zoom the canvas fits to (12px text stays about 7.8px). One rule for every graph size. */
export const FIT_FLOOR = 0.65;

/**
 * Fit-to-view options: zoom out to show the graph, never below FIT_FLOOR. A graph too wide for the canvas at the floor does not
 * shrink further: the canvas asks for room (the palette collapses to an overlay), and if it still does not fit it is fitted to
 * its Start state and panned (see FitManager in flow-canvas.tsx).
 */
export function fitFor(_stateCount?: number): { padding: number; minZoom: number; maxZoom: number } {
  return { padding: 0.08, minZoom: FIT_FLOOR, maxZoom: 1.1 };
}

/** Whether a graph `graphWidth` flow-px wide fits a canvas `paneWidth` px wide at the floor (24px of margin each side). */
export function fitsAtFloor(graphWidth: number, paneWidth: number): boolean {
  return graphWidth * FIT_FLOOR + 48 <= paneWidth;
}
