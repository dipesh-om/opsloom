"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { AlertTriangleIcon, BarChart3Icon, InfoIcon } from "lucide-react";
import { PlatformHttpError } from "@wb/types";
import type { ColumnType, ReportColumnDTO } from "@wb/types";
import { AutoChart, BarChart, LineChart } from "@wb/ui/blocks/charts";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { chartQuery, shapeSeries } from "@wb/core/reports/series";
import { parseReportSearchParams, pruneViewState, toReportSearchParams, type ReportViewState } from "@wb/core/reports/url";
import { reportParams, useMyReports, useReport, REPORT_CHART_LIMIT, useReportChartRows, useReportRows } from "@wb/core/reports/use-report";
import { useOps } from "@/components/ops-context";
import { isBadGroupBy } from "./bad-group-by";
import { ReportFilters, type DimensionInfo } from "./report-filters";
import { ReportGroupBy } from "./report-group-by";
import { ReportHeader } from "./report-header";
import { ReportDiff } from "./report-diff";
import { ReportPivot } from "./report-pivot";
import { kMinErrorText, withSuppressed } from "@wb/core/reports/suppressed";
import { ReportTable } from "./report-table";
import { usePageTitle } from "@/components/use-page-title";
import { formatCount } from "@/components/number-format";

/** `seen` keeps its order; a dimension in `now` replaces its entry (a result's real type beats the definition's guess) or is appended. */
function mergeDimensions(seen: DimensionInfo[], now: DimensionInfo[]): DimensionInfo[] {
  const out = new Map(seen.map((d) => [d.key, d]));
  for (const d of now) out.set(d.key, d.type === "text" && out.get(d.key) ? { ...d, type: out.get(d.key)!.type } : d);
  return [...out.values()];
}

const NO_STATE: ReportViewState = { filters: [], sorts: [], groupBy: null };

/**
 * One report: header, filters, group-by, chart, caveats and the grid. The view state lives in the URL (`?f= &s= &g=`);
 * every change is a history entry. The definition (`GET /v1/reports/:id`) is for report managers; a reader who may only
 * view works from the rows result (its columns and caveats), so the page degrades instead of failing.
 */
export function ReportPage({ reportId }: { reportId: string }) {
  const { seg, workspaceId, workspaceName, permissions } = useOps();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const parsed = React.useMemo(() => parseReportSearchParams(new URLSearchParams(searchParams.toString())), [searchParams]);
  const state = parsed?.state ?? NO_STATE;
  const setState = React.useCallback(
    (next: ReportViewState) => {
      const qs = toReportSearchParams(next).toString();
      router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname],
  );

  const [view, setView] = React.useState<"table" | "pivot" | "diff">("table");
  const canManage = permissions.includes("manage_reports");
  // readers without manage_reports cannot read the definition: skip the request, and the rows request does not wait on it
  const meta = useReport(reportId, canManage);
  const metaPending = canManage && meta.isPending;
  const mine = useMyReports(workspaceId);
  const def = meta.data?.definition;
  // A saved grouping the server refuses (`bad_group_by`) is dropped for the report's own grain, with a notice, not an error page.
  const [savedGroupRefused, setSavedGroupRefused] = React.useState(false);
  const groupBy = state.groupBy ?? (savedGroupRefused ? undefined : def?.display?.groupBy);
  const rowsQuery = useReportRows(reportId, { filters: state.filters, sorts: state.sorts, groupBy }, !metaPending);

  const savedGroupBad = rowsQuery.isError && state.groupBy === null && !savedGroupRefused && isBadGroupBy(rowsQuery.error);
  if (savedGroupBad) setSavedGroupRefused(true); // adjusting state while rendering (React's documented pattern): once, then the query reruns without the grouping

  const { fetchNextPage } = rowsQuery;
  const loadMore = React.useCallback(() => void fetchNextPage(), [fetchNextPage]);
  const pages = rowsQuery.data?.pages;
  const last = pages?.at(-1);
  const rows = React.useMemo(() => (pages ?? []).flatMap((p) => withSuppressed(p.rows, p.suppressed)), [pages]);
  const columns: ReportColumnDTO[] = React.useMemo(() => last?.columns ?? [], [last]);

  // Every dimension ever seen: the definition's, then those of results (a group-by removes columns from a result).
  const [seen, setSeen] = React.useState<DimensionInfo[]>([]);
  const dimensions = mergeDimensions(seen, [
    ...(def?.dimensions ?? []).map((d): DimensionInfo => ({ key: d.key, label: d.label, type: d.bucket ? "date" : "text" })),
    ...columns.filter((c) => c.kind === "dimension").map((c): DimensionInfo => ({ key: c.key, label: c.label, type: c.type as ColumnType })),
  ]);
  // adjusting state while rendering (React's documented pattern): only when a new dimension shows up
  if (JSON.stringify(dimensions) !== JSON.stringify(seen)) setSeen(dimensions);
  const [labels] = React.useState(() => new Map<string, string>());

  // The chart reads its own grain (x and series dimensions, 1000 rows), never the grid's grouping or loaded pages.
  // TODO: chart type, x, series and y come from the definition, which only report managers can read; readers get the automatic chart.
  const measureKeys = [...(def?.measures ?? []).map((m) => m.key), ...columns.filter((c) => c.kind === "measure").map((c) => c.key)];
  const cq = chartQuery(def?.display, dimensions, [...new Set(measureKeys)]);
  const chartRows = useReportChartRows(reportId, { filters: state.filters, sorts: cq?.sorts ?? [], groupBy: cq?.groupBy }, !metaPending && !rowsQuery.isPending && cq !== null);

  const name = meta.data?.name ?? mine.data?.find((r) => r.id === reportId)?.name ?? "Report";
  usePageTitle(name);
  // A new grouping removes dimensions from the result: sorts and filters on keys it no longer has are dropped with it.
  const changeGroupBy = (g: string[]) => {
    const measureKeys = [...(def?.measures ?? []).map((m) => m.key), ...columns.filter((c) => c.kind === "measure").map((c) => c.key)];
    // sorts apply to the grouped result; filters apply before the group by, so any known dimension stays filterable
    const sortKeys = new Set<string>([...g, ...measureKeys]);
    const filterKeys = new Set<string>([...dimensions.map((d) => d.key), ...measureKeys]);
    setState(pruneViewState({ ...state, groupBy: g }, { sortKeys, filterKeys }));
  };
  const crumbs = [{ label: workspaceName, href: `/${seg}` }, { label: "Reports" }, { label: name }];

  if (metaPending || savedGroupBad || (rowsQuery.isPending && !rowsQuery.isError)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader crumbs={crumbs} />
        <p className="px-3 py-6 text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }
  // Only when there is nothing to show: with pages loaded, a failed next page keeps the grid (inline retry below).
  if (rowsQuery.isError && !rowsQuery.data) {
    const viewChanged = state.filters.length > 0 || state.sorts.length > 0 || state.groupBy !== null;
    return <Problem crumbs={crumbs} error={rowsQuery.error} onRetry={() => void rowsQuery.refetch()} onReset={viewChanged ? () => setState(NO_STATE) : undefined} canManage={canManage} />;
  }

  const chart = chartRows.data ? shapeSeries(chartRows.data, def?.display) : null;
  const exportParams = reportParams({ filters: state.filters, sorts: state.sorts, groupBy });
  const shownGroup = groupBy ?? columns.filter((c) => c.kind === "dimension").map((c) => c.key);
  const failed = meta.data?.status === "failed";
  const canPivot = dimensions.length >= 2 && columns.some((c) => c.kind === "measure");
  const others = (mine.data ?? []).filter((r) => r.id !== reportId);
  const canDiff = dimensions.length >= 1 && others.length > 0;
  const total = last?.total ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="report-page">
      <PageHeader crumbs={crumbs} />
      <ReportHeader
        reportId={reportId}
        name={name}
        description={meta.data?.description ?? null}
        canManage={canManage}
        canExport={permissions.includes("export_data")}
        exportParams={exportParams}
        freshness={{ refreshedAt: last?.refreshedAt ?? null, nextRefreshAt: meta.data?.nextRefreshAt ?? null, failed, stale: last?.stale ?? false, failedAt: failed ? (meta.data?.lastRefresh?.at ?? null) : null }}
      />
      {savedGroupRefused && (
        <p role="status" className="mx-3 mt-2 flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs text-muted-foreground">
          <InfoIcon className="size-3.5" aria-hidden /> This report&apos;s saved grouping could not be used, so it is shown at its own grain. Pick a grouping from the menu.
        </p>
      )}
      {meta.data?.status === "broken" && (
        <p role="alert" className="mx-3 mt-2 flex items-center gap-1.5 rounded-md border border-destructive/40 px-2 py-1 text-xs text-destructive">
          <AlertTriangleIcon className="size-3.5" aria-hidden /> This report no longer matches its tables. A builder needs to fix its definition.
        </p>
      )}
      {parsed?.warnings.length ? (
        <p role="status" className="mx-3 mt-2 rounded-md bg-muted px-2 py-1 text-xs">
          {parsed.warnings.includes("bad_filters") ? "The filters in this link could not be read and were ignored. " : ""}
          {parsed.warnings.includes("bad_sort") ? "The sort in this link could not be read and was ignored." : ""}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <ReportFilters reportId={reportId} dimensions={dimensions} filters={state.filters} labels={labels} onChange={(filters) => setState({ ...state, filters })} />
        {dimensions.length > 0 && view === "table" && <ReportGroupBy dimensions={dimensions} value={shownGroup} onChange={changeGroupBy} />}
        {(canPivot || canDiff) && (
          <div role="group" aria-label="View" className="ml-auto flex gap-1">
            <Button type="button" size="xs" variant={view === "table" ? "secondary" : "outline"} aria-pressed={view === "table"} onClick={() => setView("table")} data-testid="report-view-table">Table</Button>
            {canPivot && (
              <Button type="button" size="xs" variant={view === "pivot" ? "secondary" : "outline"} aria-pressed={view === "pivot"} onClick={() => setView("pivot")} data-testid="report-view-pivot">Pivot</Button>
            )}
            {canDiff && (
              <Button type="button" size="xs" variant={view === "diff" ? "secondary" : "outline"} aria-pressed={view === "diff"} onClick={() => setView("diff")} data-testid="report-view-diff">Compare</Button>
            )}
          </div>
        )}
      </div>
      {(last?.caveats.length ?? 0) > 0 && view !== "diff" && (
        <p data-testid="report-caveats" className="mx-3 mb-2 flex items-start gap-1.5 text-xs text-muted-foreground">
          <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{last!.caveats.map((c) => c.message).join(" ")}</span>
        </p>
      )}
      {chart && view === "table" && (
        <div className="px-3 pb-2" data-testid="report-chart">
          {def?.display?.chart === "line" ? (
            <LineChart data={chart.data} xKey={chart.xKey} series={chart.series} height={260} />
          ) : def?.display?.chart === "bar" ? (
            <BarChart data={chart.data} xKey={chart.xKey} series={chart.series} height={260} />
          ) : (
            <AutoChart data={chart.data} xKey={chart.xKey} series={chart.series} height={260} />
          )}
          {/* TODO: a truncated chart is partial (first 1000 groups); the server has no aggregate-over-the-rest. */}
          {chartRows.data?.nextCursor && <p data-testid="report-chart-truncated" className="mt-1 text-xs text-muted-foreground">The chart shows only the first {formatCount(REPORT_CHART_LIMIT)} groups; narrow the filters to see the rest.</p>}
        </div>
      )}
      {view === "table" && (
      <div className="flex items-center gap-2 border-t px-3 py-1 text-xs text-muted-foreground" data-testid="report-count">
        {last?.totalIsEstimate ? "About " : ""}
        {formatCount(total)} {total === 1 ? "row" : "rows"}
        {last?.truncated ? " (the report keeps only its first rows; narrow the filters)" : ""}
      </div>
      )}
      {view === "diff" && canDiff ? (
        <ReportDiff key={reportId} reportId={reportId} others={others} dimensions={dimensions} measures={columns.filter((c) => c.kind === "measure")} definitionMeasures={def?.measures} />
      ) : view === "pivot" && canPivot ? (
        <ReportPivot reportId={reportId} dimensions={dimensions} measures={columns.filter((c) => c.kind === "measure")} definitionMeasures={def?.measures} filters={state.filters} />
      ) : (
      <ReportTable
        columns={columns}
        rows={rows}
        // TODO: units come from the definition, which only report managers can read; readers see plain numbers until the rows result carries units.
        measures={def?.measures}
        sorts={state.sorts}
        onSortsChange={(sorts) => setState({ ...state, sorts })}
        loading={false}
        hasMore={rowsQuery.hasNextPage && !rowsQuery.isFetchNextPageError}
        loadingMore={rowsQuery.isFetchingNextPage}
        onLoadMore={loadMore}
        total={total}
        totalIsEstimate={last?.totalIsEstimate ?? false}
      />
      )}
      {rowsQuery.isFetchNextPageError && (
        <p role="alert" data-testid="report-next-page-error" className="flex items-center gap-2 border-t px-3 py-1.5 text-xs text-destructive">
          <AlertTriangleIcon className="size-3.5" aria-hidden /> Could not load more rows.
          <Button size="sm" variant="outline" onClick={loadMore}>Retry</Button>
        </p>
      )}
    </div>
  );
}

/** Not ready (409), no grant (404, as for a missing report), scope not supported (403), anything else with Retry. */
function Problem({ crumbs, error, onRetry, onReset, canManage }: { crumbs: { label: string; href?: string }[]; error: unknown; onRetry(): void; onReset?: () => void; canManage: boolean }) {
  const http = error instanceof PlatformHttpError ? error : null;
  let body: React.ReactNode;
  if (http?.code === "report_not_ready") {
    body = <EmptyState icon={<BarChart3Icon />} title="This report is not ready yet" description={canManage ? "It has not been built, or its last build failed. Build it from the builder." : "It has not been built yet. Try again later."} action={<Button size="sm" variant="outline" onClick={onRetry}>Check again</Button>} />;
  } else if (http?.status === 404) {
    body = <EmptyState icon={<BarChart3Icon />} title="Report not found" description="It does not exist, or you do not have access to it." />;
  } else if (http?.code === "report_scope_unsupported") {
    body = <EmptyState icon={<BarChart3Icon />} title="This report cannot show your data" description="Your access is limited in a way this report does not cover. Ask a report manager to add that scope to the report." />;
  } else if (http?.code === "k_min_fixed_view") {
    body = <EmptyState icon={<BarChart3Icon />} title="This report is fixed for your role" description={kMinErrorText(http) ?? undefined} action={onReset ? <Button size="sm" variant="outline" onClick={onReset}>Reset view</Button> : undefined} />;
  } else {
    body = <EmptyState icon={<AlertTriangleIcon />} title="Could not load the report" description={error instanceof Error ? error.message : undefined} action={<div className="flex gap-2"><Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>{onReset && http && http.status >= 400 && http.status < 500 && <Button size="sm" variant="outline" onClick={onReset}>Reset view</Button>}</div>} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader crumbs={crumbs} />
      <div data-testid="report-problem" data-code={http?.code ?? "error"}>{body}</div>
    </div>
  );
}
