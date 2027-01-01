"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Loader2Icon, TimerIcon } from "lucide-react";
import type { Page, SlaRunDTO } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useRunsRealtime } from "@/lib/use-runs-realtime";
import { useWorkspace } from "@/lib/workspace";
import { formatDateTime } from "@wb/core/format";
import { useGraph, useWorkflow } from "./data";
import { dueText, groupByState, SLA_STATUSES, slaChip, slaFiltersToSearch, slaQuery, type SlaFilters, type SlaStatus, type SlaTone } from "./sla";

const ALL = "__all";

const TONE: Record<SlaTone, string> = {
  danger: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  warning: "bg-warning-subtle text-warning-foreground",
  success: "bg-success-subtle text-success-foreground",
};

const STATUS_LABEL: Record<SlaStatus, string> = { breached: "Late", at_risk: "At risk", ok: "On track" };

/** The runs of one workflow that wait on a timer, per state, soonest due first, with the server's verdict as a chip. */
export function SlaPanel({ workflowId, filters }: { workflowId: string; filters: SlaFilters }) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const router = useRouter();
  const pathname = usePathname();
  const live = useRunsRealtime();
  const workflow = useWorkflow(workflowId);
  const versionId = workflow.data ? (workflow.data.versions.find((v) => v.status === "published") ?? workflow.data.versions[0])?.id : undefined;
  const graph = useGraph(versionId ?? "");
  const states = versionId ? (graph.data?.states ?? []) : [];

  const q = slaQuery(workflowId, filters);
  const sla = useInfiniteQuery({
    queryKey: qk.runsSla(wsId, q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => platform.get<Page<SlaRunDTO>>(`/v1/workspaces/${wsId}/runs/sla`, { ...q, before: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = sla.data?.pages.flatMap((p) => p.items) ?? [];
  const groups = groupByState(rows);

  function setFilter(key: keyof SlaFilters, value: string) {
    const next: SlaFilters = { ...filters };
    if (value === ALL) delete next[key];
    else (next as Record<string, string>)[key] = value;
    router.replace(`${pathname}${slaFiltersToSearch(next)}`);
  }

  const name = workflow.data?.name ?? "Workflow";
  return (
    <>
      <PageHeader
        crumbs={[{ label: "Workflows", href: `${base}/workflows` }, { label: name, href: `${base}/workflows/${workflowId}` }, { label: "SLA" }]}
        actions={
          <Button size="sm" variant="outline" asChild>
            <Link href={`${base}/runs?workflow=${workflowId}`}>All runs</Link>
          </Button>
        }
      />
      <p className="border-b px-4 py-2 text-xs text-muted-foreground">
        Running runs that wait on a state timer. A run is at risk when 20% or less of its wait is left, and late once the timer is due. You see the runs you may read.
      </p>
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <Select value={filters.state ?? ALL} onValueChange={(v) => setFilter("state", v)}>
          <SelectTrigger size="sm" className="h-7 min-w-40 text-xs" aria-label="Filter by state">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any state</SelectItem>
            {states.map((s) => (
              <SelectItem key={s.key} value={s.key}>
                {s.name}
              </SelectItem>
            ))}
            {filters.state && !states.some((s) => s.key === filters.state) && <SelectItem value={filters.state}>{filters.state}</SelectItem>}
          </SelectContent>
        </Select>
        <Select value={filters.status ?? ALL} onValueChange={(v) => setFilter("status", v)}>
          <SelectTrigger size="sm" className="h-7 min-w-32 text-xs" aria-label="Filter by SLA status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            {SLA_STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {STATUS_LABEL[s]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span data-testid="live-status" data-status={live} className="ml-auto text-xs text-muted-foreground">
          {live === "live" ? "Live" : live === "connecting" ? "Connecting…" : "Reconnecting…"}
        </span>
      </div>

      {sla.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : sla.isError ? (
        <ErrorState title="Couldn&apos;t load the SLA view" description={describeError(sla.error).title} onRetry={() => void sla.refetch()} retrying={sla.isRefetching} className="p-4" />
      ) : rows.length === 0 ? (
        <EmptyState icon={<TimerIcon />} title="No runs are waiting on a timer" description="Runs show here while a state timer is pending. Change the filters to see others." />
      ) : (
        <div className="space-y-4 p-4">
          {groups.map((g) => (
            <section key={g.key} aria-labelledby={`sla-state-${g.key}`} data-testid="sla-state" data-state={g.key}>
              <h2 id={`sla-state-${g.key}`} className={cn("mb-1", sectionTitleClass)}>
                {g.name} <span className="text-xs font-normal text-muted-foreground">({g.items.length})</span>
              </h2>
              <ul className="divide-y rounded-md border">
                {g.items.map((r) => {
                  const chip = slaChip(r.status);
                  return (
                    <li key={r.runId} data-testid="sla-row" data-run-id={r.runId} data-status={r.status} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                      <Link href={`${base}/runs/${r.runId}`} className="font-medium hover:text-primary">
                        Run #{r.runNo}
                      </Link>
                      <span data-testid="sla-chip" className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap", TONE[chip.tone])}>
                        {chip.label}
                      </span>
                      <span className="text-xs text-muted-foreground">{dueText(r.remainingMinutes)}</span>
                      <span className="ml-auto text-xs text-muted-foreground">
                        <time dateTime={r.dueAt}>Due {formatDateTime(r.dueAt)}</time>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {sla.hasNextPage && (
            <div className="flex justify-center">
              <Button size="sm" variant="outline" onClick={() => void sla.fetchNextPage()} disabled={sla.isFetchingNextPage}>
                {sla.isFetchingNextPage && <Loader2Icon className="animate-spin" />}
                Load more
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
