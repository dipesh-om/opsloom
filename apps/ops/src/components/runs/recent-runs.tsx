"use client";

import * as React from "react";
import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import { HistoryIcon } from "lucide-react";
import { RunStatusEnum, type Page, type RunSummaryDTO } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid";
import { parseRunFilters, runHref, toRunSearchParams } from "@wb/core/runs/tasks-runs";
import { useOps } from "@/components/ops-context";
import { FilterSelect, ListSkeleton, RunStatusBadge, useRunsRealtime, useUrlFilters } from "./run-bits";
import { RelativeTime } from "@/components/relative-time";

const PAGE = 50;

/** Recent runs: state, run status and last activity. Bound runs open the record, standalone runs the run view. */
export function RecentRuns() {
  const { workspaceId, seg, workspaceName } = useOps();
  const platform = usePlatform();
  const [filters, setFilters] = useUrlFilters(parseRunFilters, toRunSearchParams);
  useRunsRealtime(workspaceId);

  const query = useInfiniteQuery({
    queryKey: tk.recentRuns(workspaceId, { ...filters }),
    queryFn: ({ pageParam }) =>
      platform.get<Page<RunSummaryDTO>>(`/v1/workspaces/${workspaceId}/recent-runs`, { ...filters, before: pageParam ?? undefined, limit: PAGE }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const runs = query.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = Boolean(filters.status || filters.workflow || filters.table);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader crumbs={[{ label: workspaceName, href: `/${seg}` }, { label: "Recent runs" }]} />
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2 sm:px-4">
        <FilterSelect
          label="Status"
          className="capitalize"
          itemClassName="capitalize"
          value={filters.status}
          onChange={(v) => setFilters({ ...filters, status: RunStatusEnum.safeParse(v).data })}
          allLabel="All statuses"
          options={RunStatusEnum.options.map((x) => ({ value: x, label: x }))}
        />
        {filtered && <Button variant="ghost" size="sm" onClick={() => setFilters({})}>Clear filters</Button>}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {query.isPending ? (
          <ListSkeleton label="Loading runs" />
        ) : query.isError ? (
          <ErrorState title="Runs could not be loaded" onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : runs.length === 0 ? (
          <EmptyState className="py-20" icon={<HistoryIcon />} title={filtered ? "No runs match these filters" : "No runs yet"} description={filtered ? "Try other filters." : "Runs of your workflows show up here."} />
        ) : (
          <ul aria-label="Recent runs" className="divide-y">
            {runs.map((r) => (
              <li key={r.id} data-testid="run-item" data-run-id={r.id} data-bound={r.rowId ? "true" : "false"} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                <Link href={runHref(seg, r)} prefetch={false} className="-my-0.5 min-w-0 flex-1 truncate py-0.5 font-medium text-primary hover:underline">
                  {r.workflowName} #{r.runNo}
                </Link>
                <span className="text-sm">{r.state?.name ?? "No state"}</span>
                <RunStatusBadge status={r.status} />
                <RelativeTime iso={r.updatedAt} className="w-24 text-right text-xs text-muted-foreground" />
              </li>
            ))}
          </ul>
        )}
        {query.hasNextPage && (
          <div className="p-3 text-center">
            <Button variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>Load more</Button>
          </div>
        )}
      </div>
    </div>
  );
}
