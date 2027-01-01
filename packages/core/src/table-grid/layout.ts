// Per-user column layout (UserTableState.columns / ViewDTO.columns) ↔ @wb/ui DataGrid layout.
// Grid ids are column keys; array order is column order; `frozen` ↔ `pinned`.
import type { ColumnDTO, ColumnLayout } from "@wb/types";
import type { GridColumnState, GridLayout } from "@wb/ui/blocks/data-grid";

function liveKeys(columns: ColumnDTO[]): Set<string> {
  return new Set(columns.filter((c) => c.deletedAt === null).map((c) => c.key));
}

/**
 * Saved entries for live columns ordered by `position`, then every live column the layout doesn't mention, ordered by
 * ColumnDTO.position with its table defaults (width, hidden). Entries for unknown or deleted columns are dropped.
 */
export function toGridLayout(cols: ColumnLayout[], columns: ColumnDTO[]): GridLayout {
  const live = liveKeys(columns);
  const seen = new Set<string>();
  const out: GridColumnState[] = [];
  for (const c of [...cols].sort((a, b) => a.position - b.position)) {
    if (!live.has(c.key) || seen.has(c.key)) continue;
    seen.add(c.key);
    const g: GridColumnState = { id: c.key };
    if (c.width !== undefined) g.width = c.width;
    if (c.frozen !== undefined) g.pinned = c.frozen;
    if (c.hidden !== undefined) g.hidden = c.hidden;
    out.push(g);
  }
  const rest = columns.filter((c) => c.deletedAt === null && !seen.has(c.key)).sort((a, b) => a.position - b.position);
  for (const c of rest) {
    const g: GridColumnState = { id: c.key };
    if (c.width !== null) g.width = c.width;
    if (c.hidden) g.hidden = true;
    out.push(g);
  }
  return out;
}

/** Grid layout → ColumnLayout[] with positions 0…n-1 by array order; unknown or deleted ids are dropped. */
export function fromGridLayout(layout: GridLayout, columns: ColumnDTO[]): ColumnLayout[] {
  const live = liveKeys(columns);
  const seen = new Set<string>();
  const out: ColumnLayout[] = [];
  for (const g of layout) {
    if (!live.has(g.id) || seen.has(g.id)) continue;
    seen.add(g.id);
    const c: ColumnLayout = { key: g.id, position: out.length };
    if (g.width !== undefined) c.width = g.width;
    if (g.hidden !== undefined) c.hidden = g.hidden;
    if (g.pinned !== undefined) c.frozen = g.pinned;
    out.push(c);
  }
  return out;
}
