"use client";

import * as React from "react";
import Link from "next/link";
import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { Loader2Icon, RotateCcwIcon } from "lucide-react";
import { toast } from "sonner";
import type { JobDTO, Page } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { RelTime } from "../runs/rel-time";
import type { RawParams } from "../runs/runs-filters";
import { deadReasonLabel } from "../runs/badges";
import { JobStatusBadge } from "../runs/status-badge";
import { safeJson } from "./events-tab";
import { TextFilter } from "./filter-bar";
import { canRetryJob, retryHint } from "./job-retry";
import { JOB_STATUSES, type LedgerFilterResult, type LedgerFilters } from "./ledger-filters";
import { ErrorState } from "@wb/ui/blocks/error-state";

const ALL = "__all";

/** Gap (02): `JobDTO.lastError` is free text from the executor; it is shown here only because the route needs monitor_runs.
 * The job ledger. Dead jobs can be retried by monitor_runs holders. */
export function JobsTab({ filters, raw, onFilter }: { filters: LedgerFilterResult; raw: RawParams; onFilter: (change: LedgerFilters) => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId, base, me } = useWorkspace();
  const q = filters.query;
  const jobs = useInfiniteQuery({
    queryKey: qk.jobs(wsId, q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => platform.get<Page<JobDTO>>(`/v1/workspaces/${wsId}/jobs`, { ...q, before: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = jobs.data?.pages.flatMap((p) => p.items) ?? [];
  const rawRun = typeof raw.run === "string" ? raw.run : "";
  const [refusal, setRefusal] = React.useState<{ job: string; title: string } | null>(null);

  const retry = useMutation({
    mutationFn: (id: string) => platform.post<JobDTO>(`/v1/jobs/${id}/retry`),
    onSuccess: (job) => {
      setRefusal(null);
      // The server's answer replaces the row at once; the refetch below settles the rest.
      queryClient.setQueriesData<InfiniteData<Page<JobDTO>, string | undefined>>({ queryKey: qk.jobsAll(wsId) }, (old) =>
        old ? { ...old, pages: old.pages.map((p) => ({ ...p, items: p.items.map((j) => (j.id === job.id ? job : j)) })) } : old,
      );
      toast.success("Job queued again");
    },
    // Not optimistic, so nothing to revert but the view: it goes back to what the server has, with the reason shown.
    onError: (e, id) => setRefusal({ job: id, title: describeError(e).title }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.jobsAll(wsId) }),
  });

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">Every emitter firing creates jobs. Failed jobs retry with backoff; jobs that ran out of attempts are dead and can be retried here.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={q.status ?? ALL} onValueChange={(v) => onFilter({ status: v === ALL ? undefined : v })}>
          <SelectTrigger size="sm" className="h-7 min-w-32 text-xs capitalize" aria-label="Filter by job status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            {JOB_STATUSES.map((s) => (
              <SelectItem key={s} value={s} className="capitalize">
                {s}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <TextFilter label="Filter by job kind" value={q.kind ?? ""} placeholder="Job kind" onCommit={(v) => onFilter({ kind: v || undefined })} className="w-40" />
        <TextFilter label="Filter by run id" value={q.run ?? rawRun} placeholder="Run id" mono className="w-72" onCommit={(v) => onFilter({ run: v || undefined })} />
        {filters.invalidRun && <span role="alert" className="text-xs text-destructive">That is not a run id, so it is not applied.</span>}
      </div>
      {refusal && (
        <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {refusal.title}
        </p>
      )}
      {jobs.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : jobs.isError ? (
        <ErrorState title="Couldn&apos;t load jobs" description={describeError(jobs.error).title} onRetry={() => void jobs.refetch()} retrying={jobs.isRefetching} />
      ) : (
        <div className="overflow-hidden rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-3">Status</TableHead>
                <TableHead>Job</TableHead>
                <TableHead>Run</TableHead>
                <TableHead>Result</TableHead>
                <TableHead className="text-right">Depth</TableHead>
                <TableHead className="text-right">Tries</TableHead>
                <TableHead>Created</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((j) => (
                <TableRow key={j.id} data-testid="job-row" data-job-id={j.id} className="align-top">
                  <TableCell className="py-1.5 pl-3">
                    <JobStatusBadge job={j} />
                    {j.status === "dead" && deadReasonLabel(j.deadReason) && <p className="mt-0.5 text-xs text-muted-foreground">{deadReasonLabel(j.deadReason)}</p>}
                  </TableCell>
                  <TableCell className="max-w-[28rem] py-1.5 whitespace-normal">
                    <span className="font-medium">{j.kind}</span>
                    {j.lastError && <p className="mt-0.5 text-xs break-words text-destructive">{j.lastError}</p>}
                  </TableCell>
                  <TableCell className="py-1.5 text-xs">
                    {j.runId ? (
                      <Link href={`${base}/runs/${j.runId}`} className="font-mono text-primary hover:underline">
                        {j.runId.slice(0, 8)}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="max-w-56 truncate py-1.5 font-mono text-xs text-muted-foreground" title={safeJson(j.result)}>
                    {j.result === null || j.result === undefined ? "—" : safeJson(j.result)}
                  </TableCell>
                  <TableCell className="py-1.5 text-right text-xs text-muted-foreground tabular-nums">{j.depth}</TableCell>
                  <TableCell className="py-1.5 text-right text-xs text-muted-foreground tabular-nums">
                    {j.attempts}/{j.maxAttempts}
                  </TableCell>
                  <TableCell className="py-1.5 text-xs text-muted-foreground">
                    <RelTime iso={j.createdAt} />
                  </TableCell>
                  <TableCell className="py-1 pr-3 text-right">
                    {canRetryJob(me, j) ? (
                      <Button size="xs" variant="outline" disabled={retry.isPending && retry.variables === j.id} onClick={() => retry.mutate(j.id)}>
                        {retry.isPending && retry.variables === j.id ? <Loader2Icon className="animate-spin" /> : <RotateCcwIcon />}
                        Retry
                      </Button>
                    ) : (
                      <span className="sr-only">{retryHint(me, j)}</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                    No jobs match.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {jobs.hasNextPage && (
        <div className="flex justify-center">
          <Button size="sm" variant="outline" onClick={() => void jobs.fetchNextPage()} disabled={jobs.isFetchingNextPage}>
            {jobs.isFetchingNextPage && <Loader2Icon className="animate-spin" />}
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}
