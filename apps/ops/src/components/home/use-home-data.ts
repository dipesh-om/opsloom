"use client";

import { useQuery } from "@tanstack/react-query";
import type { Page, RecentRunDTO, SlaDueRunDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid/keys";
import { useTaskCounts } from "@/components/shell/use-workspace-data";

const DUE_PAGE = 50;

/** Waiting tasks: one page of 200, shared with the sidebar badge (same key, same request). */
export const useHomeTasks = useTaskCounts;

/** Overdue and at-risk runs (one page of 50 each) and whether the workspace has any timed run (a one-row request without a status). */
export function useHomeDue(workspaceId: string) {
  const platform = usePlatform();
  const get = (q: Record<string, string | number>) => platform.get<Page<SlaDueRunDTO>>(`/v1/workspaces/${workspaceId}/runs/sla`, q);
  return useQuery({
    queryKey: tk.slaRuns(workspaceId, { home: true }),
    queryFn: async () => {
      const [breached, atRisk, any] = await Promise.all([
        get({ status: "breached", limit: DUE_PAGE }),
        get({ status: "at_risk", limit: DUE_PAGE }),
        get({ limit: 1 }),
      ]);
      return { breached, atRisk, anyTimedRun: any.items.length > 0 };
    },
    retry: false,
  });
}

/** The five latest runs. */
export function useHomeRecent(workspaceId: string) {
  const platform = usePlatform();
  return useQuery({
    queryKey: tk.recentRuns(workspaceId, { home: true }),
    queryFn: () => platform.get<Page<RecentRunDTO>>(`/v1/workspaces/${workspaceId}/recent-runs`, { limit: 5 }),
    retry: false,
  });
}
