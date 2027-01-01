"use client";

import { keepPreviousData, useQueries, useQuery } from "@tanstack/react-query";
import type { FunctionDetailDTO, FunctionRef, InflowConnection, InflowConnectorManifest, InflowRun, InflowRunDetailDTO, InflowSync, Page, TypeSchema } from "@wb/types";
import { isActiveRun } from "@/components/inflow/run-view";
import { transformKey } from "@/components/inflow/mapping";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";

export function useConnectorTypes(enabled: boolean) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.inflowConnectorTypes(), enabled, staleTime: 60_000, queryFn: () => platform.get<InflowConnectorManifest[]>("/v1/inflow/connector-types") });
}

/** `GET /v1/workspaces/:ws/inflow/connections` (view_inflow_runs): names and connector keys only are used here; credentials are never shown. */
export function useConnections(ws: string, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.connections(ws), enabled, queryFn: () => platform.get<InflowConnection[]>(`/v1/workspaces/${ws}/inflow/connections`) });
}

export function useSyncs(tableId: string, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.syncs(tableId), enabled, queryFn: () => platform.get<InflowSync[]>(`/v1/tables/${tableId}/inflow/syncs`) });
}

/** A sync's newest run, or null when it has none. */
export function useLastRun(syncId: string, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({
    queryKey: qk.syncLastRun(syncId),
    enabled,
    queryFn: async (): Promise<InflowRun | null> => (await platform.get<Page<InflowRun>>(`/v1/inflow/syncs/${syncId}/runs`, { limit: 1 })).items[0] ?? null,
  });
}

/**
 * Output schemas of the mapping's transform functions, by `transformKey` (pinned version id, else function id), for the
 * design-time type check. A function that cannot be read (or has no published version) is left out: not checked here.
 */
export function useTransformOutputs(refs: FunctionRef[]): Map<string, TypeSchema> {
  const platform = usePlatform();
  const ids = [...new Set(refs.map((r) => r.functionId))];
  const results = useQueries({
    queries: ids.map((id) => ({ queryKey: qk.functionDetail(id), staleTime: 30_000, retry: false, queryFn: () => platform.get<FunctionDetailDTO>(`/v1/functions/${id}`) })),
  });
  const out = new Map<string, TypeSchema>();
  refs.forEach((ref) => {
    const detail = results[ids.indexOf(ref.functionId)]?.data;
    if (!detail) return;
    const version = detail.versions.find((v) => v.id === (ref.versionId ?? detail.function.publishedVersionId));
    if (version) out.set(transformKey(ref), version.outputSchema);
  });
  return out;
}

/** While a run is in progress, poll: realtime is the fast path, this covers a lost first broadcast or a dropped socket. */
const POLL_MS = 4000;

/** A sync's run history, newest first (02: `view_inflow_runs`). Keyed by sync and limit. */
export function useSyncRuns(syncId: string, limit: number, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({
    queryKey: qk.syncRuns(syncId, limit),
    enabled,
    // The previous limit's page stays on screen while a longer one loads; a slow answer only ever fills its own key.
    placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.data?.items.some((r) => isActiveRun(r.status)) ? POLL_MS : false),
    queryFn: () => platform.get<Page<InflowRun>>(`/v1/inflow/syncs/${syncId}/runs`, { limit }),
  });
}

/** One run with its errors (up to 1,000, from the server). The error samples may hold personal data: shown as text only. */
export function useInflowRunDetail(runId: string, enabled: boolean, active: boolean) {
  const platform = usePlatform();
  return useQuery({
    queryKey: qk.inflowRun(runId),
    enabled,
    refetchInterval: active ? POLL_MS : false,
    queryFn: () => platform.get<InflowRunDetailDTO>(`/v1/inflow/runs/${runId}`),
  });
}
