"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ExternalLinkIcon, Loader2Icon, PlayCircleIcon, PlayIcon } from "lucide-react";
import type { Page, RunSummaryDTO } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useRunsRealtime } from "@/lib/use-runs-realtime";
import { useWorkspace } from "@/lib/workspace";
import { useTableOptions, useWorkspaceWorkflows } from "@/components/workflow/data";
import { runStatusBadge } from "./badges";
import { startedByLabel } from "./lineage";
import { opsRecordUrl } from "./ops-link";
import { RelTime } from "./rel-time";
import { createLatest } from "@/lib/latest";
import { RUN_STATUSES, runFiltersToSearch, runsQuery, setRunFilter, type RunFilters } from "./runs-filters";
import { StartRunDialog } from "./start-run-dialog";
import { RunStatusBadge } from "./status-badge";
import { useMemberNames } from "./use-run-data";
import { ErrorState } from "@wb/ui/blocks/error-state";

const ALL = "__all";

/** Runs of the workspace (any member sees the runs they may read), filtered by workflow, bound table and status. */
export function RunsTable({ filters }: { filters: RunFilters }) {
  const platform = usePlatform();
  const { wsId, base, me } = useWorkspace();
  const router = useRouter();
  const pathname = usePathname();
  const [starting, setStarting] = React.useState(false);
  const live = useRunsRealtime();

  const workflows = useWorkspaceWorkflows();
  const tables = useTableOptions();
  const members = useMemberNames();
  const workflowList = React.useMemo(() => (workflows.data ?? []).filter((w) => !w.archivedAt), [workflows.data]);
  const standalone = workflowList.filter((w) => !w.tableId && w.publishedVersionId);
  const showStartHint = workflows.isSuccess && standalone.length === 0;
  const tableName = new Map(tables.options.map((t) => [t.id, t.name] as const));

  // The filters are part of the key: another filter is another cache entry, so rows of the old filter are never shown.
  const q = runsQuery(filters);
  const runs = useInfiniteQuery({
    queryKey: qk.runs(wsId, q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => platform.get<Page<RunSummaryDTO>>(`/v1/workspaces/${wsId}/runs`, { ...q, before: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = runs.data?.pages.flatMap((p) => p.items) ?? [];

  // Changes build on the latest REQUESTED filters: `filters` (the page's props) lags the URL by a server round trip.
  const [latest] = React.useState(() => createLatest<RunFilters>(filters, runFiltersToSearch));
  React.useEffect(() => latest.observe(filters), [latest, filters]);
  function setFilter(key: keyof RunFilters, value: string) {
    const next = latest.update((cur) => setRunFilter(cur, key, value === ALL ? undefined : value));
    router.replace(`${pathname}${runFiltersToSearch(next)}`);
  }

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Runs" }]}
        actions={
          <Button size="sm" onClick={() => setStarting(true)} disabled={standalone.length === 0} aria-describedby={showStartHint ? "start-run-hint" : undefined}>
            <PlayIcon />
            Start run
          </Button>
        }
      />
      {showStartHint && (
        <p id="start-run-hint" className="border-b px-4 py-2 text-xs text-muted-foreground">
          No standalone workflow has a published version, so there is nothing to start. Publish one first.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <Select value={filters.workflow ?? ALL} onValueChange={(v) => setFilter("workflow", v)}>
          <SelectTrigger size="sm" className="h-7 min-w-44 text-xs" aria-label="Filter by workflow">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All workflows</SelectItem>
            {workflowList.map((w) => (
              <SelectItem key={w.id} value={w.id}>
                {w.name}
              </SelectItem>
            ))}
            {filters.workflow && !workflowList.some((w) => w.id === filters.workflow) && <SelectItem value={filters.workflow}>Unknown workflow</SelectItem>}
          </SelectContent>
        </Select>
        <Select value={filters.table ?? ALL} onValueChange={(v) => setFilter("table", v)}>
          <SelectTrigger size="sm" className="h-7 min-w-40 text-xs" aria-label="Filter by table">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any table</SelectItem>
            {tables.options.map((t) => (
              <SelectItem key={t.id} value={t.id}>
                {t.name}
              </SelectItem>
            ))}
            {filters.table && !tableName.has(filters.table) && <SelectItem value={filters.table}>Unknown table</SelectItem>}
          </SelectContent>
        </Select>
        <Select value={filters.status ?? ALL} onValueChange={(v) => setFilter("status", v)}>
          <SelectTrigger size="sm" className="h-7 min-w-32 text-xs" aria-label="Filter by status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            {RUN_STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {runStatusBadge(s).label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span data-testid="live-status" data-status={live} className="ml-auto text-xs text-muted-foreground">
          {live === "live" ? "Live" : live === "connecting" ? "Connecting…" : "Reconnecting…"}
        </span>
      </div>

      {runs.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : runs.isError ? (
        <ErrorState title="Couldn&apos;t load runs" description={describeError(runs.error).title} onRetry={() => void runs.refetch()} retrying={runs.isRefetching} className="p-4" />
      ) : rows.length === 0 ? (
        <EmptyState icon={<PlayCircleIcon />} title="No runs match" description="Start a run, or change the filters." />
      ) : (
        <>
          {/* shrink-0: the shell's content column is a flex column with a bounded height, and a scroll container (overflow-x-auto) may shrink to zero height, which puts its rows under the Load more button */}
          <Table containerProps={{ className: "shrink-0" }}>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Workflow</TableHead>
                <TableHead>Run</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Record</TableHead>
                <TableHead>Started by</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Updated</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const href = `${base}/runs/${r.id}`;
                const record = opsRecordUrl(wsId, r);
                return (
                  <TableRow key={r.id} data-testid="run-row" data-run-id={r.id} className="cursor-pointer" onClick={() => router.push(href)}>
                    <TableCell className="py-1.5 pl-4">
                      <Link href={href} className="-my-0.5 inline-flex items-center py-0.5 font-medium hover:text-primary" onClick={(e) => e.stopPropagation()}>
                        {r.workflowName}
                      </Link>
                    </TableCell>
                    <TableCell className="py-1.5 font-mono text-xs text-muted-foreground">#{r.runNo}</TableCell>
                    <TableCell className="py-1.5">{r.state?.name ?? "—"}</TableCell>
                    <TableCell className="py-1.5">
                      <RunStatusBadge status={r.status} />
                    </TableCell>
                    <TableCell className="py-1.5 text-xs">
                      {r.tableId ? (
                        <span className="inline-flex items-center gap-1">
                          {tableName.get(r.tableId) ?? "Table"}
                          {record && (
                            <a href={record} target="_blank" rel="noreferrer" aria-label={`Open the ${tableName.get(r.tableId) ?? "table"} record in ops`} className="text-primary" onClick={(e) => e.stopPropagation()}>
                              <ExternalLinkIcon className="size-3" />
                            </a>
                          )}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">Standalone</span>
                      )}
                    </TableCell>
                    <TableCell className="py-1.5 text-muted-foreground">{startedByLabel(r.startedBy, me.userId, r.startedBy ? members.get(r.startedBy) : null)}</TableCell>
                    <TableCell className="py-1.5 text-xs text-muted-foreground">
                      <RelTime iso={r.startedAt} />
                    </TableCell>
                    <TableCell className="py-1.5 text-xs text-muted-foreground">
                      <RelTime iso={r.updatedAt} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {runs.hasNextPage && (
            <div className="flex justify-center p-3">
              <Button size="sm" variant="outline" onClick={() => void runs.fetchNextPage()} disabled={runs.isFetchingNextPage}>
                {runs.isFetchingNextPage && <Loader2Icon className="animate-spin" />}
                Load more
              </Button>
            </div>
          )}
        </>
      )}
      <StartRunDialog open={starting} onOpenChange={setStarting} defaultWorkflowId={filters.workflow} />
    </>
  );
}
