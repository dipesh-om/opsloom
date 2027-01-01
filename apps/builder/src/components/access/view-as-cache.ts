// View-as preview rows, facets and groups must never be served from, or leak into, a cache: the grid caches them under
// the same keys as the admin's own lists plus a `viewAs` param (`['table', id, 'rows'|'facets'|'groups', ..., {viewAs}]`),
// with the app's default freshness. A role's access can change at any time, so these queries are removed on entering
// and leaving the preview and when access changes. The admin's own keys (no `viewAs`) never match.
import type { QueryClient } from "@tanstack/react-query";

const GRID_LISTS = new Set(["rows", "facets", "groups"]);

/** True for a grid list query (rows, facets, groups) of `tableId` made as some subject (`viewAs` set). */
export function isViewAsGridKey(key: readonly unknown[], tableId?: string): boolean {
  if (key[0] !== "table" || typeof key[1] !== "string" || (tableId !== undefined && key[1] !== tableId)) return false;
  if (typeof key[2] !== "string" || !GRID_LISTS.has(key[2])) return false;
  const params = key[key.length - 1];
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  const v = (params as { viewAs?: unknown }).viewAs;
  return typeof v === "string" && v !== "";
}

/** Removes every view-as grid query of the table (`tableId` omitted: of every table). */
export function purgeViewAsCaches(queryClient: QueryClient, tableId?: string): void {
  queryClient.removeQueries({ predicate: (q) => isViewAsGridKey(q.queryKey, tableId) });
}
