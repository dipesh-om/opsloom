import type { QueryClient } from "@tanstack/react-query";

/**
 * After a row was saved, created or changed status: the group counts and each expanded group's rows (a row can move to
 * another group or leave the filter) are stale. The flat grid patches rows in place, so the row lists are refetched
 * only while a grouped view of this table is mounted (an inactive, cached group query does not count). Returns whether
 * the row lists were invalidated, so a caller that invalidates them anyway can skip the duplicate.
 */
export function invalidateGroups(queryClient: QueryClient, tableId: string): boolean {
  const groupsKey = ["table", tableId, "groups"] as const;
  const grouped = queryClient.getQueryCache().findAll({ queryKey: groupsKey, type: "active" }).length > 0;
  void queryClient.invalidateQueries({ queryKey: groupsKey });
  if (grouped) void queryClient.invalidateQueries({ queryKey: ["table", tableId, "rows"] });
  return grouped;
}
