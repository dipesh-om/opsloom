"use client";

// Data hooks of the report page: the reader's reports, one report's definition (managers only), rows with keyset
// paging, facets, and the manual refresh. Reads are as the caller (the server applies grants and scopes).
import * as React from "react";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { encodeFilters, encodeSorts, PlatformHttpError, REPORT_LIMITS } from "@wb/types";
import type { FacetResult, FilterItem, ReportDiffParams, ReportDiffResult, ReportDTO, ReportRefreshDTO, ReportRowsResult, SortSpec } from "@wb/types";
import { usePlatform } from "../platform/react";
import type { MyReportDTO } from "./types.ts";

export const REPORT_PAGE_SIZE = 100;

export const rk = {
  all: ["reports"] as const,
  mine: (ws: string) => ["reports", "mine", ws] as const,
  one: (id: string) => ["reports", "one", id] as const,
  rows: (id: string, params: unknown) => ["reports", "rows", id, params] as const,
  chart: (id: string, params: unknown) => ["reports", "rows", id, "chart", params] as const,
  diff: (id: string, params: unknown) => ["reports", "diff", id, params] as const,
  facets: (id: string, dim: string, params: unknown) => ["reports", "facets", id, dim, params] as const,
};

export interface ReportQueryState {
  filters: FilterItem[];
  sorts: SortSpec[];
  /** undefined = leave it to the server (the definition's default); [] = no grouping. */
  groupBy?: string[];
  /** Drill-down: the server's `cell` token of a rollup row; lists the built rows behind it (not with `groupBy`). */
  cell?: string;
}

/** The query string of `GET /v1/reports/:id/rows` and `/export` (`after` and `limit` are added per page). */
export function reportParams(state: ReportQueryState): Record<string, string> {
  const params: Record<string, string> = {};
  if (state.filters.length) params.filters = encodeFilters(state.filters);
  if (state.sorts.length) params.sort = encodeSorts(state.sorts);
  if (state.groupBy !== undefined) params.groupBy = state.groupBy.join(",");
  if (state.cell !== undefined) params.cell = state.cell;
  return params;
}

/** Reports the caller can view. A server without the route (404) or a reader with none gives []. */
export function useMyReports(workspaceId: string) {
  const platform = usePlatform();
  return useQuery({
    queryKey: rk.mine(workspaceId),
    retry: false,
    queryFn: async () => {
      try {
        return await platform.get<MyReportDTO[]>(`/v1/workspaces/${workspaceId}/my-reports`);
      } catch (err) {
        if (err instanceof PlatformHttpError && (err.status === 404 || err.status === 403)) return [] as MyReportDTO[];
        throw err;
      }
    },
  });
}

/**
 * The report definition and status (`GET /v1/reports/:id`, permission manage_reports). A reader who may only view
 * gets null: the page then works from the rows result alone.
 */
export function useReport(reportId: string, enabled = true) {
  const platform = usePlatform();
  return useQuery({
    queryKey: rk.one(reportId),
    enabled,
    retry: false,
    queryFn: async () => {
      try {
        return await platform.get<ReportDTO>(`/v1/reports/${encodeURIComponent(reportId)}`);
      } catch (err) {
        if (err instanceof PlatformHttpError && (err.status === 403 || err.status === 404)) return null;
        throw err;
      }
    },
  });
}

/** Rows, 100 per page, keyset (`nextCursor` → `after`). `enabled: false` waits for the state to be known. */
export function useReportRows(reportId: string, state: ReportQueryState, enabled = true) {
  const platform = usePlatform();
  const params = reportParams(state);
  return useInfiniteQuery({
    queryKey: rk.rows(reportId, params),
    enabled,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => platform.get<ReportRowsResult>(`/v1/reports/${encodeURIComponent(reportId)}/rows`, { ...params, limit: REPORT_PAGE_SIZE, ...(pageParam ? { after: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
  });
}

/** One request, no paging: the server's largest page (`REPORT_LIMITS.pageSizeMax`; a larger `limit` is a 422). */
export const REPORT_CHART_LIMIT = REPORT_LIMITS.pageSizeMax;

/**
 * Rows for the chart only: same filters as the grid, its own grouping and sort (see `chartQuery`), one request of up to
 * 500 rows without paging; a `nextCursor` on the result says there were more. The grid's loaded pages never feed the chart.
 */
export function useReportChartRows(reportId: string, state: ReportQueryState, enabled = true) {
  const platform = usePlatform();
  const params = { ...reportParams(state), limit: REPORT_CHART_LIMIT };
  return useQuery({
    queryKey: rk.chart(reportId, params),
    enabled,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: () => platform.get<ReportRowsResult>(`/v1/reports/${encodeURIComponent(reportId)}/rows`, params),
  });
}

/** A pivot's rollup: `groupBy=<row>,<col>` in one request of up to 500 cells (`nextCursor` set = there were more). */
export function useReportPivot(reportId: string, state: ReportQueryState, enabled = true) {
  const platform = usePlatform();
  const params = { ...reportParams(state), limit: REPORT_CHART_LIMIT };
  return useQuery({
    queryKey: rk.rows(reportId, { pivot: params }),
    enabled,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: () => platform.get<ReportRowsResult>(`/v1/reports/${encodeURIComponent(reportId)}/rows`, params),
  });
}

/** Diff of two built reports (`GET /v1/reports/:id/diff`), paged by the server's cursor. `enabled: false` waits for a valid choice. */
export function useReportDiff(reportId: string, params: Omit<ReportDiffParams, "after" | "limit">, enabled = true) {
  const platform = usePlatform();
  return useInfiniteQuery({
    queryKey: rk.diff(reportId, params),
    enabled,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => platform.get<ReportDiffResult>(`/v1/reports/${encodeURIComponent(reportId)}/diff`, { ...params, limit: String(REPORT_PAGE_SIZE), ...(pageParam ? { after: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** The values of one dimension with counts (`GET /v1/reports/:id/facets/:dimension`); `within` narrows by text. */
export function useReportFacets(reportId: string, dimension: string, filters: FilterItem[], opts: { within?: string; enabled?: boolean } = {}) {
  const platform = usePlatform();
  const params: Record<string, string> = {};
  if (filters.length) params.filters = encodeFilters(filters);
  if (opts.within) params.q = opts.within;
  return useQuery({
    queryKey: rk.facets(reportId, dimension, params),
    enabled: opts.enabled ?? true,
    placeholderData: keepPreviousData,
    queryFn: () => platform.get<FacetResult>(`/v1/reports/${encodeURIComponent(reportId)}/facets/${dimension}`, params),
  });
}

const REFRESH_POLL_MS = 3000;
const REFRESH_POLL_MAX_MS = 120_000;
const REFRESH_DONE = new Set(["succeeded", "failed", "skipped"]);

/**
 * `POST /v1/reports/:id/refresh` (manage_reports); 409 report_not_ready and 429 rate_limited reach the caller as errors.
 * A refresh runs in the background: after the POST the refresh with the returned id is polled (every 3 s, at most 2 minutes) until it
 * is succeeded, failed or skipped, and the report, its rows and the reader's list are invalidated then too, so the grid,
 * the chart and the "Refreshed" time follow the new data.
 */
export function useRefreshReport(reportId: string) {
  const platform = usePlatform();
  const qc = useQueryClient();
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const invalidate = React.useCallback(() => {
    void qc.invalidateQueries({ queryKey: rk.one(reportId) });
    void qc.invalidateQueries({ queryKey: ["reports", "rows", reportId] });
    void qc.invalidateQueries({ queryKey: ["reports", "facets", reportId] });
    void qc.invalidateQueries({ queryKey: ["reports", "mine"] });
  }, [qc, reportId]);
  return useMutation({
    mutationFn: () => platform.post<{ refreshId: string }>(`/v1/reports/${encodeURIComponent(reportId)}/refresh`),
    onSettled: invalidate,
    onSuccess: (started) => {
      void (async () => {
        const deadline = Date.now() + REFRESH_POLL_MAX_MS;
        while (alive.current && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, REFRESH_POLL_MS));
          if (!alive.current) return;
          try {
            const res = await platform.get<ReportRefreshDTO[] | { items: ReportRefreshDTO[] }>(`/v1/reports/${encodeURIComponent(reportId)}/refreshes`, { limit: 5 });
            const items = Array.isArray(res) ? res : res.items;
            const mine = started?.refreshId ? items.find((r) => r.id === started.refreshId) : [...items].sort((x, y) => y.createdAt.localeCompare(x.createdAt))[0];
            if (mine && REFRESH_DONE.has(mine.status)) {
              invalidate();
              return;
            }
          } catch {
            // a failed poll is retried until the deadline
          }
        }
        if (alive.current) invalidate();
      })();
    },
  });
}
