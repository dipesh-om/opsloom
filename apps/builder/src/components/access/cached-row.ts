// The previewed row for the record preview. The shared grid fetches its own rows, so the preview does not hold a list;
// the grid's cache holds the pages it loaded as the subject (every key carries `viewAs`), and the clicked row is read
// from there. Only a query made as this subject counts: the admin's own cached rows (other values, other columns)
// must never stand in for what the subject sees.
import type { ListRowsResult, RowDTO } from "@wb/types";

export type CachedRowsQuery = { queryKey: readonly unknown[]; data: unknown; dataUpdatedAt?: number };

const hasPages = (d: unknown): d is { pages: ListRowsResult[] } => !!d && typeof d === "object" && Array.isArray((d as { pages?: unknown }).pages);

/** Newest answer first (queries without `dataUpdatedAt` keep their order, after those with one). */
export function findPreviewRow(queries: readonly CachedRowsQuery[], viewAs: string, rowId: string): RowDTO | null {
  const ordered = [...queries].sort((a, b) => (b.dataUpdatedAt ?? 0) - (a.dataUpdatedAt ?? 0));
  for (const q of ordered) {
    const params = q.queryKey[q.queryKey.length - 1] as { viewAs?: unknown } | undefined;
    if (!params || typeof params !== "object" || params.viewAs !== viewAs || !hasPages(q.data)) continue;
    for (const page of q.data.pages) {
      const hit = page.rows.find((r) => r.id === rowId);
      if (hit) return hit;
    }
  }
  return null;
}
