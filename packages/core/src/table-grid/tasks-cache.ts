import type { QueryClient } from "@tanstack/react-query";

const isMyTasks = (queryKey: readonly unknown[], workspaceId?: string) =>
  queryKey[0] === "ws" && queryKey[2] === "my-tasks" && (workspaceId === undefined || queryKey[1] === workspaceId);

/**
 * Makes every `my-tasks` query read AFTER the change that just happened. A plain invalidate is not enough: when a first fetch is
 * still running (a slow first load, no data cached yet) TanStack lets the invalidation join that fetch, which was sent before the
 * change and comes back without the new task, then clears the invalidated flag. So the in-flight fetch is cancelled first (it is
 * reverted, not failed) and the invalidation starts a new one.
 */
export async function refetchFresh(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey });
}

/**
 * After a run started or an action was taken: every `my-tasks` query is stale (the shell's counts that drive the named
 * button of a waiting row, the table's waiting rows, the tasks list). Without `workspaceId` it covers all workspaces: the
 * caller's id comes from the table's meta, which may not be there (yet), and a missed refresh leaves the new task
 * unseen until the next unrelated refetch (the cell then shows the pill and the chevron).
 */
export function invalidateMyTasks(queryClient: QueryClient, workspaceId?: string): Promise<void> {
  const predicate = (q: { queryKey: readonly unknown[] }) => isMyTasks(q.queryKey, workspaceId);
  return queryClient.cancelQueries({ predicate }).then(() => queryClient.invalidateQueries({ predicate }));
}

/** True for the `["ws", ws, "my-tasks", ...]` keys (the realtime path refetches those fresh, the rest plainly). */
export const isMyTasksKey = (queryKey: readonly unknown[]): boolean => isMyTasks(queryKey);
