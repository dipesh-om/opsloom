"use client";

// react-query hooks over `usePlatform()` for the reports routes (analytics spec §11.1, `reports.controller.ts`).
// Types are `@wb/types` through `./reports-dto`.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceDTO } from "@wb/types";
import { floorOf } from "../components/reports/kmin-model";
import { refreshPollInterval } from "../components/reports/build-model";
import { usePlatform } from "./platform";
import { qk } from "./query-keys";
import type { ReportAccessDTO, ReportDefinition, ReportDTO, ReportPreviewResult, ReportRefreshDTO, ReportSaveResult, ReportSummaryDTO } from "./reports-dto";
import { useWorkspace } from "./workspace";

const wsBase = (ws: string) => `/v1/workspaces/${ws}/reports`;
const one = (id: string) => `/v1/reports/${encodeURIComponent(id)}`;

/** `GET …/reports?q=&status=` (manage_reports). */
export function useReports(filter: { q?: string; status?: string } = {}) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({ queryKey: qk.reports(wsId, filter), queryFn: () => platform.get<ReportSummaryDTO[]>(wsBase(wsId), filter) });
}

/** `GET /v1/reports/:id`. */
export function useReport(id: string | undefined) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.report(id ?? ""), queryFn: () => platform.get<ReportDTO>(one(id as string)),
    enabled: !!id,
    refetchInterval: (query) => (query.state.data?.status === "building" ? 2000 : false),
  });
}

/** `POST …/reports`: 201 draft `ReportDTO`; 409 `duplicate_key`, 422 `invalid_key` / `invalid_definition`. */
export function useCreateReport() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { key: string; name: string; description?: string; definition: ReportDefinition }) => platform.post<ReportDTO>(wsBase(wsId), body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.reportsAll(wsId) }),
  });
}

/** `PUT /v1/reports/:id/definition`: `{report, problems}`; 409 `conflict` on a stale `lockVersion`. */
export function useSaveDefinition(id: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { definition: ReportDefinition; lockVersion: number }) => platform.put<ReportSaveResult>(`${one(id)}/definition`, body),
    onSuccess: (res) => {
      queryClient.setQueryData(qk.report(id), res.report);
      // coverage and the generated SQL are computed from the saved definition
      void queryClient.invalidateQueries({ queryKey: qk.reportAccess(id) });
      void queryClient.invalidateQueries({ queryKey: qk.reportSql(id) });
      return queryClient.invalidateQueries({ queryKey: qk.reportsAll(wsId) });
    },
  });
}

/** `POST /v1/reports/:id/preview`: 200 rows as the designer; a 15 s timeout is `statement_timeout`. */
export function usePreviewReport(id: string) {
  const platform = usePlatform();
  return useMutation({ mutationFn: (body: { definition: ReportDefinition; limit?: number }) => platform.post<ReportPreviewResult>(`${one(id)}/preview`, body) });
}

/** `GET /v1/reports/:id/sql`: the generated SELECT and DDL, read-only. */
export function useReportSql(id: string, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.reportSql(id), queryFn: () => platform.get<{ sql: string }>(`${one(id)}/sql`), enabled });
}

/** `POST /v1/reports/:id/build`: 202 `{refreshId}`; 422 `invalid_definition`, `report_too_large`. */
export function useBuildReport(id: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => platform.post<{ refreshId: string }>(`${one(id)}/build`),
    onSuccess: () =>
      Promise.all([queryClient.invalidateQueries({ queryKey: qk.report(id) }), queryClient.invalidateQueries({ queryKey: qk.reportsAll(wsId) }), queryClient.invalidateQueries({ queryKey: qk.reportRefreshes(id) })]),
  });
}

/** `GET /v1/reports/:id/refreshes`: the refresh log (a bare array, newest first, last 50); polled while a build is running. */
export function useReportRefreshes(id: string, poll: boolean) {
  const platform = usePlatform();
  return useQuery({
    queryKey: qk.reportRefreshes(id),
    queryFn: () => platform.get<ReportRefreshDTO[]>(`${one(id)}/refreshes`),
    refetchInterval: (query) => refreshPollInterval(query.state.data, poll),
  });
}

/** `PUT /v1/reports/:id/schedule`: the cron is always read in IST; 422 `invalid_config`. */
export function useSaveSchedule(id: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { cron: string | null; refreshOnChange: boolean; debounceSeconds?: number }) => platform.put<unknown>(`${one(id)}/schedule`, body),
    // the response shape is not in the spec: refetch the report (its lockVersion may have moved)
    onSuccess: () => Promise.all([queryClient.invalidateQueries({ queryKey: qk.report(id) }), queryClient.invalidateQueries({ queryKey: qk.reportsAll(wsId) })]),
  });
}

/** `GET /v1/reports/:id/access`: grants and the per-role coverage check. */
export function useReportAccess(id: string) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.reportAccess(id), queryFn: () => platform.get<ReportAccessDTO>(`${one(id)}/access`) });
}

/** `PUT /v1/reports/:id/access`: `{grants}` (overrides omitted: left as they are, and no `manage_access` needed); returns the new access with its coverage. */
export function useSaveAccess(id: string) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { grants: ReportAccessDTO["grants"]; overrides?: ReportAccessDTO["overrides"] }) => platform.put<ReportAccessDTO>(`${one(id)}/access`, body),
    onSuccess: (access) => {
      queryClient.setQueryData(qk.reportAccess(id), access);
      // an override change queues a build: the report's `rebuildRequired` moved
      void queryClient.invalidateQueries({ queryKey: qk.report(id) });
    },
  });
}

/** The workspace's k_min floor (`settings.reports.kMinFloor`, else the default) for the Access panel's small-group editor. */
export function useWorkspaceFloor(): number {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const q = useQuery({ queryKey: qk.workspace(wsId), queryFn: () => platform.get<WorkspaceDTO>(`/v1/workspaces/${wsId}`) });
  return floorOf(q.data?.settings);
}
