"use client";

import * as React from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { PlatformHttpError, type ModuleDTO, type Page, type TaskCountDTO, type TaskDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid/keys";
import { shownCounts, type ShownCounts } from "./task-counts.ts";

/** The workspace's modules → tables, filtered by `t:view` on the server. `initial` is the server-rendered list. */
export function useModules(workspaceId: string, initial?: ModuleDTO[]) {
  const platform = usePlatform();
  return useQuery({
    queryKey: tk.modules(workspaceId),
    queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${workspaceId}/modules`),
    initialData: initial,
  });
}

/**
 * Waiting tasks of the signed-in user, by table. A workspace whose engine is not deployed yet has none.
 *
 * Two reads (wb#1016). The first page of `my-tasks` (limit 200) renders the shell at once: `items`, and `total` / `byTable` from that page
 * (floors when `hasMore`). When the page was full, `my-tasks/count` is then asked in the background (cached 60 s; a task action invalidates
 * `my-tasks` queries, so it refreshes too) and its exact `total` / `byTable` replace the floors; `floor` says whether the shown numbers are
 * "or more" (the page was full and the count is not here yet, or the count stopped at its cap). `hasMore` stays what it was: the first page
 * does not hold every task, which is what the table's waiting rows depend on, whatever the count says. A count that fails keeps the floors.
 */
export type TaskCounts = ShownCounts & { items: TaskDTO[]; hasMore: boolean };

export function useTaskCounts(workspaceId: string): UseQueryResult<TaskCounts, Error> {
  const platform = usePlatform();
  const first = useQuery({
    queryKey: tk.myTasks(workspaceId, { counts: true }),
    queryFn: async () => {
      try {
        const page = await platform.get<Page<TaskDTO>>(`/v1/workspaces/${workspaceId}/my-tasks`, { limit: 200 });
        const byTable: Record<string, number> = {};
        for (const t of page.items) if (t.run.tableId) byTable[t.run.tableId] = (byTable[t.run.tableId] ?? 0) + 1;
        return { total: page.items.length, byTable, items: page.items, hasMore: page.nextCursor != null };
      } catch (err) {
        if (err instanceof PlatformHttpError && err.status === 404) return { total: 0, byTable: {} as Record<string, number>, items: [] as TaskDTO[], hasMore: false };
        throw err;
      }
    },
    retry: false,
  });
  const exact = useQuery({
    queryKey: tk.myTasks(workspaceId, { exactCount: true }),
    queryFn: () => platform.get<TaskCountDTO>(`/v1/workspaces/${workspaceId}/my-tasks/count`),
    enabled: first.data?.hasMore === true,
    staleTime: 60_000,
    retry: false,
  });
  const data = React.useMemo((): TaskCounts | undefined => {
    if (!first.data) return undefined;
    const shown = shownCounts(first.data, first.data.hasMore ? exact.data : undefined);
    return { ...first.data, ...shown };
  }, [first.data, exact.data]);
  return { ...first, data } as UseQueryResult<TaskCounts, Error>;
}
