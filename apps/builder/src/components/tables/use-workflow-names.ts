"use client";

import { useQuery } from "@tanstack/react-query";
import type { WorkflowSummaryDTO } from "@wb/types";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";

/**
 * Workflow names by status column id (`TableWorkflowDTO` carries no name, `WorkflowSummaryDTO` does). Best effort:
 * with no access to the list, or before the workflows endpoint exists, the map is empty and screens fall back to
 * the status column's own label. Pass `enabled: false` for a table with no status column: nothing to name.
 */
export function useWorkflowNames(enabled = true): { byStatusColumn: Map<string, WorkflowSummaryDTO>; byId: Map<string, WorkflowSummaryDTO> } {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const q = useQuery({
    queryKey: qk.workflows(wsId),
    queryFn: () => platform.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${wsId}/workflows`),
    retry: false,
    enabled,
  });
  const list = q.data ?? [];
  return {
    byStatusColumn: new Map(list.flatMap((w) => (w.statusColumnId ? [[w.statusColumnId, w] as const] : []))),
    byId: new Map(list.map((w) => [w.id, w] as const)),
  };
}
