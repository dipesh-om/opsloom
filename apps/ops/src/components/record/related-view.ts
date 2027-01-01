import type { ColumnDTO, RelatedGroup, RelatedItem, RelatedRowsResult, RowDTO } from "@wb/types";

// CE-O6: pure helpers for the Related card (the endpoint decides what the reader may see; nothing here widens it).

type Format = (col: ColumnDTO, value: unknown) => string;

/**
 * Groups worth a box: the `<column>:out` groups repeat what the Links panel shows, and a group with nothing in it is noise.
 * A `step` group is the exception: the server keeps a binding with no run so the card can say "No run yet" (`hideEmpty`,
 * used below `lg`, drops it too).
 */
export function visibleGroups(r: RelatedRowsResult | undefined, opts: { hideEmpty?: boolean } = {}): RelatedGroup[] {
  return (r?.groups ?? []).filter((g) => (g.latest !== null || (g.group.kind === "step" && !opts.hideEmpty)) && !g.group.key.endsWith(":out"));
}

export type RowSummary = { title: string; fields: { label: string; text: string; masked: boolean }[] };

/** A related row as a title and its first filled columns (position order). Hidden columns are absent from `values` already. */
export function rowSummary(row: RowDTO, columns: readonly ColumnDTO[], format: Format, limit = 4): RowSummary {
  const masked = new Set(row.masked ?? []);
  const fields: RowSummary["fields"] = [];
  for (const c of [...columns].sort((a, b) => a.position - b.position)) {
    if (fields.length >= limit) break;
    if (c.deletedAt !== null || c.hidden || c.isSystem || !(c.key in row.values)) continue;
    const text = safe(format, c, row.values[c.key]);
    if (text !== "") fields.push({ label: c.label, text, masked: masked.has(c.key) });
  }
  return { title: row.displayId, fields };
}

export type ChangeSummary = { at: string; origin: string; actorId: string | null; from: string; to: string };

export function changeSummary(item: Extract<RelatedItem, { type: "change" }>, col: ColumnDTO | undefined, format: Format): ChangeSummary {
  const side = (v: unknown) => (v === null || v === undefined || v === "" ? "(empty)" : col ? safe(format, col, v) || "(empty)" : asText(v));
  return { at: item.at, origin: item.origin, actorId: item.actorId, from: side(item.from), to: side(item.to) };
}

/** The older records of one group over the pages fetched so far (the first page may carry `latest`, the rest only history). */
export function historyOf(pages: readonly RelatedRowsResult[], key: string): RelatedItem[] {
  return pages.flatMap((p) => p.groups.find((g) => g.group.key === key)?.history ?? []);
}

/** A stored form the formatter does not understand falls back to its plain string instead of breaking the card. */
function safe(format: Format, col: ColumnDTO, value: unknown): string {
  try {
    return format(col, value);
  } catch {
    return asText(value);
  }
}

const asText = (v: unknown): string => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));
