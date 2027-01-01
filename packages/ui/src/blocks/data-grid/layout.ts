import { clampColumnWidth, COLUMN_MAX_WIDTH, COLUMN_MIN_WIDTH } from "../../lib/table-contract.ts";
import type { DataGridColumn, GridColumnState, GridLayout } from "./types";

export const DEFAULT_COLUMN_WIDTH = 160;
export const MIN_COLUMN_WIDTH = COLUMN_MIN_WIDTH;
export const MAX_COLUMN_WIDTH = COLUMN_MAX_WIDTH;

/**
 * The full, ordered layout for a set of columns: entries of `layout` for columns that still exist (in
 * layout order), then every other column in definition order (hidden when `defaultHidden`).
 */
export function normalizeLayout<T>(columns: DataGridColumn<T>[], layout: GridLayout | null | undefined): GridColumnState[] {
  const known = new Map(columns.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const out: GridColumnState[] = [];
  for (const entry of layout ?? []) {
    if (!known.has(entry.id) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push({ ...entry });
  }
  for (const c of columns) {
    if (seen.has(c.id)) continue;
    out.push({ id: c.id, hidden: c.defaultHidden ? true : undefined });
  }
  return out;
}

/** Moves column `id` before (or after) `targetId`. */
export function moveColumn(layout: GridColumnState[], id: string, targetId: string, after = false): GridColumnState[] {
  if (id === targetId) return layout;
  const from = layout.findIndex((c) => c.id === id);
  if (from < 0) return layout;
  const next = [...layout];
  const [item] = next.splice(from, 1);
  let to = next.findIndex((c) => c.id === targetId);
  if (to < 0) return layout;
  if (after) to += 1;
  next.splice(to, 0, item);
  return next;
}

export function patchColumn(layout: GridColumnState[], id: string, patch: Partial<GridColumnState>): GridColumnState[] {
  return layout.map((c) => (c.id === id ? { ...c, ...patch } : c));
}

/** The layout without the host-owned (`fixed`) columns, which the user cannot move, size, hide or pin and which must never be saved. The same array when none is fixed. */
export function withoutFixed<C extends { id: string; fixed?: boolean }>(layout: GridLayout, columns: readonly C[]): GridLayout {
  const fixed = new Set(columns.filter((c) => c.fixed).map((c) => c.id));
  return fixed.size === 0 ? layout : layout.filter((c) => !fixed.has(c.id));
}

/** z-index of a pinned (start or end) header, above every unpinned header's resize handle. */
export const PINNED_HEADER_Z = 3;

/**
 * z-index of a column's resize handle. An unpinned header is no stacking context, so its handle competes with the pinned headers at the header row's
 * level: it must be under them (a column that ends on a pinned column's edge, or sits under it, then never takes that column's handle or is pressed through
 * its header), yet above the headers it overlaps by 3 px. A pinned header is its own stacking context, so its handle only has to be above its content.
 */
export function handleZIndex(pinned: boolean): number {
  return pinned ? 10 : 1;
}

/**
 * Which edge of each visible column's header carries its resize handle. A plain column: the right edge. A host-owned (`fixed`)
 * column: none, unless the host made it `resizable`. A column pinned at the end has it on its LEFT edge (drag left to widen), and the
 * column just before it gives up its right handle there: both would sit on the same 6 px, and the pinned column's is the one that must win.
 */
export function resizeHandles(order: readonly string[], endPinned: readonly string[], resizable: ReadonlySet<string>, fixed: ReadonlySet<string>): Map<string, "left" | "right" | "none"> {
  const out = new Map<string, "left" | "right" | "none">();
  const end = new Set(endPinned);
  order.forEach((id, i) => {
    const next = order[i + 1];
    const nextOwnsEdge = next !== undefined && end.has(next) && !end.has(id) && resizable.has(next);
    out.set(id, fixed.has(id) && !resizable.has(id) ? "none" : end.has(id) ? "left" : nextOwnsEdge ? "none" : "right");
  });
  return out;
}

/**
 * Where a header's resize handle sits: astride the edge it moves (3 px on each side), except on the right edge of the last column drawn.
 * There it stays inside its header: astride, it stuck 3 px out of the grid, so the header scrolled 2 px further right than the rows, and a
 * grouped list's column strip ended 2 px off the grids of its groups when scrolled all the way right.
 */
export function handlePlacement(edge: "left" | "right", lastDrawn: boolean): "left" | "right" | "right-inside" {
  if (edge === "left") return "left";
  return lastDrawn ? "right-inside" : "right";
}

/** Drops default values so saved layouts stay small and comparable. */
export function compactLayout(layout: GridColumnState[]): GridLayout {
  return layout.map((c) => {
    const out: GridColumnState = { id: c.id };
    if (c.width) out.width = Math.round(c.width);
    if (c.pinned) out.pinned = true;
    if (c.hidden) out.hidden = true;
    return out;
  });
}

/**
 * Ids of `priority: "low"` columns the grid hides because it is too narrow (not a saved choice). They go only when the
 * visible columns would overflow `viewportWidth` (`reserved` = fixed extras such as the select column), never when the
 * user already chose to `showAll`, when the width is not known yet, or for pinned columns.
 */
export function lowPriorityHidden<T>(columns: DataGridColumn<T>[], layout: GridColumnState[], viewportWidth: number | undefined, showAll: boolean, reserved = 0): string[] {
  if (showAll || !viewportWidth || viewportWidth <= 0) return [];
  const def = new Map(columns.map((c) => [c.id, c]));
  let total = reserved;
  const low: string[] = [];
  for (const c of layout) {
    const d = def.get(c.id);
    if (!d || c.hidden) continue;
    total += clampColumnWidth(c.width ?? d.width ?? DEFAULT_COLUMN_WIDTH, d.minWidth);
    if (d.priority === "low" && !c.pinned) low.push(c.id);
  }
  return total > viewportWidth ? low : [];
}

/** The least row height on a coarse pointer (a finger needs a 44 px target). */
export const COARSE_MIN_ROW_HEIGHT = 44;

/** The row height the grid really draws: the requested one, at least 44 px on a coarse pointer. */
export function effectiveRowHeight(requested: number, coarse: boolean): number {
  return coarse ? Math.max(requested, COARSE_MIN_ROW_HEIGHT) : requested;
}

/** How far to scroll the grid left so a cell is not under the sticky pinned columns: the part of the cell left of the pinned edge (0 when it is clear of it). */
export function hiddenUnderPinned(cellLeft: number, pinnedEdge: number): number {
  return Math.max(0, pinnedEdge - cellLeft);
}

/** How far to scroll the grid right so a cell is not under the end-pinned columns: the part of the cell right of where they start (0 when it is clear of them). */
export function hiddenUnderPinnedEnd(cellRight: number, endEdge: number, room = Number.POSITIVE_INFINITY): number {
  return Math.max(0, Math.min(cellRight - endEdge, room)); // `room`: how far the cell's left edge may still move before it goes under the start-pinned columns
}

/** What a header does with its pin: `sticky` (stays put while scrolling: any pin) and `frozen` (the user's own left freeze: the only one with the pin icon and the Unpin / Pin left item). */
export function headerPinState(pin: "start" | "end" | false): { sticky: boolean; frozen: boolean } {
  return { sticky: pin !== false, frozen: pin === "start" };
}

/**
 * The columns the grid pins at the right edge for now. A host asks for them apart from the layout (never saved, never in a view): only a column
 * the layout still shows takes it, and not one the user froze on the left or the grid hid for want of room.
 */
export function endPinnedIds(layout: readonly GridColumnState[], hiddenIds: ReadonlySet<string>, request: readonly string[] | undefined): string[] {
  if (!request || request.length === 0) return [];
  const by = new Map(layout.map((c) => [c.id, c]));
  return request.filter((id) => {
    const c = by.get(id);
    return !!c && !c.hidden && !c.pinned && !hiddenIds.has(id);
  });
}

/** Columns in the order a row draws them: the start-pinned ones first, in their pinned order, the end-pinned ones last, the rest between. Cell and column indexes (keyboard focus, the header menu) must use this one order. */
export function pinnedFirst<T extends { id: string }>(columns: readonly T[], startIds: readonly string[], endIds: readonly string[] = []): T[] {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const front = startIds.flatMap((id) => byId.get(id) ?? []);
  const back = endIds.filter((id) => !startIds.includes(id)).flatMap((id) => byId.get(id) ?? []);
  const placed = new Set([...front, ...back].map((c) => c.id));
  return [...front, ...columns.filter((c) => !placed.has(c.id)), ...back];
}
