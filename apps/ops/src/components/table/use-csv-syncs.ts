"use client";

import { useQuery } from "@tanstack/react-query";
import type { InflowConnection, InflowRun, InflowSync, Page } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";

/**
 * The CSV syncs of a table, for the Import button (`GET /v1/tables/:id/inflow/syncs` and the workspace's connections; both lists answer
 * a caller with `run_inflow_import` alone with CSV entries only). `failed` hides the button: an import never starts from a list that
 * could not be read.
 */
export function useCsvSyncs(tableId: string, workspaceId: string, enabled: boolean) {
  const platform = usePlatform();
  const syncs = useQuery({ queryKey: ["ops-import-syncs", tableId], enabled, queryFn: () => platform.get<InflowSync[]>(`/v1/tables/${tableId}/inflow/syncs`) });
  const connections = useQuery({ queryKey: ["ops-import-connections", workspaceId], enabled, queryFn: () => platform.get<InflowConnection[]>(`/v1/workspaces/${workspaceId}/inflow/connections`) });
  const csvIds = new Set((connections.data ?? []).filter((c) => c.connectorKey === "csv").map((c) => c.id));
  const csv = (syncs.data ?? []).filter((s) => s.connectionId !== null && csvIds.has(s.connectionId));
  return { syncs: csv, failed: syncs.isError || connections.isError, loading: enabled && (syncs.isPending || connections.isPending) };
}

/** A sync's newest runs (`GET /v1/inflow/syncs/:id/runs`), polled while the drawer is open so a started import shows its progress. */
export function useSyncRuns(syncId: string | null, open: boolean) {
  const platform = usePlatform();
  return useQuery({
    queryKey: ["ops-import-runs", syncId],
    enabled: open && syncId !== null,
    refetchInterval: (q) => (q.state.data?.items.some((r) => ["queued", "running", "paused"].includes(r.status)) ? 3000 : false),
    queryFn: () => platform.get<Page<InflowRun>>(`/v1/inflow/syncs/${syncId}/runs`, { limit: 10 }),
  });
}
