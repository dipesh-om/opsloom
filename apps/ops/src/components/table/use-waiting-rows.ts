"use client";

import { useQuery } from "@tanstack/react-query";
import { PlatformHttpError, type Page, type TaskDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { tk, waitingRowIds } from "@wb/core/table-grid";
import { MAX_WAITING_ROWS, readTableTasks } from "./table-tasks";

/**
 * Every task of this table for the signed-in user, from `my-tasks?table=` read page by page: the whole table, not the first 200 tasks
 * the sidebar loads. The grid's Status cells take their waiting controls from `items` (one read for the table, none per row) and the
 * "Waiting on me" filter takes `ids` from the same read. Under the `my-tasks` key, so finishing a task (which invalidates it) updates both.
 * `truncated`: more than `MAX_WAITING_ROWS` rows wait (the filter then shows the first ones).
 */
export function useWaitingRows(workspaceId: string, tableId: string, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({
    queryKey: tk.myTasks(workspaceId, { waitingRows: tableId }),
    enabled,
    retry: false,
    queryFn: async () => {
      // 404: no engine yet, nothing waits
      const { items, truncated } = await readTableTasks((path, query) => platform.get<Page<TaskDTO>>(path, query), workspaceId, tableId, (e) => e instanceof PlatformHttpError && e.status === 404);
      const ids = waitingRowIds(items, tableId);
      return { items, ids: ids.slice(0, MAX_WAITING_ROWS), truncated: truncated || ids.length > MAX_WAITING_ROWS };
    },
  });
}
