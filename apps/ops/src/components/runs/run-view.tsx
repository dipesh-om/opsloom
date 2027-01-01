"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlatformHttpError, opsRowLink, type AvailableTransitionDTO, type RowDetailDTO, type RunDetailDTO } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import { tk, TakeActionDialog, useMemberNames, useTableMeta } from "@wb/core/table-grid";
import { useOps } from "@/components/ops-context";
import { RunStatusBadge, useRunsRealtime } from "./run-bits";
import { RelativeTime } from "@/components/relative-time";
import { contextValue, humanizeKey } from "./run-text";
import { TimelineList } from "./timeline-list";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

/** A run outside any record: timeline (RunDetailDTO.history), context and the actions available now. */
export function RunView({ runId }: { runId: string }) {
  const { workspaceId, seg, workspaceName } = useOps();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [acting, setActing] = React.useState<AvailableTransitionDTO | null>(null);
  useRunsRealtime(workspaceId);

  const run = useQuery({
    queryKey: tk.run(runId),
    queryFn: () => platform.get<RunDetailDTO>(`/v1/runs/${runId}`),
    retry: false,
  });
  const available = useQuery({
    queryKey: tk.available(runId),
    queryFn: () => platform.get<AvailableTransitionDTO[]>(`/v1/runs/${runId}/available-transitions`),
    enabled: run.data?.status === "running",
    retry: false,
  });

  const tableId = run.data?.tableId ?? "";
  const rowId = run.data?.rowId ?? "";
  // A bound run acts on its real record (its version is what the checks run against).
  const row = useQuery({
    queryKey: tk.row(tableId, rowId),
    queryFn: () => platform.get<RowDetailDTO>(`/v1/tables/${tableId}/rows/${rowId}`),
    enabled: !!tableId && !!rowId,
    retry: false,
  });
  const meta = useTableMeta(tableId);
  const names = useMemberNames(workspaceId);

  const crumbs = [{ label: workspaceName, href: `/${seg}` }, { label: "Recent runs", href: `/${seg}/runs` }, { label: run.data ? `${run.data.workflowName} #${run.data.runNo}` : "Run" }];
  if (run.isPending) {
    return <div className="flex flex-1 flex-col"><PageHeader crumbs={crumbs} /><p className="px-4 py-6 text-sm text-muted-foreground">Loading…</p></div>;
  }
  // The run DTO carries no workspace; a bound run's table does. A run of another workspace is not shown here.
  const otherWorkspace = !!meta.data && meta.data.workspaceId !== workspaceId;
  if (run.isError || !run.data || otherWorkspace) {
    const notFound = otherWorkspace || (run.error instanceof PlatformHttpError && (run.error.status === 404 || run.error.status === 403));
    return <div className="flex flex-1 flex-col"><PageHeader crumbs={crumbs} /><p role="alert" className="px-4 py-6 text-sm text-destructive">{notFound ? "This run does not exist or you cannot see it." : "The run could not be loaded."}</p></div>;
  }

  const r = run.data;
  const bound = !!r.tableId && !!r.rowId;
  const rowPending = bound && row.isPending;
  const transitionNames = new Map((available.data ?? []).map((t) => [t.key, t.name]));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader crumbs={crumbs}><RunStatusBadge status={r.status} /></PageHeader>
      <div className="min-h-0 flex-1 space-y-6 overflow-auto px-4 py-4">
        <section aria-label="Summary" className="space-y-1 text-sm">
          <p><span className="text-muted-foreground">State</span> <span data-testid="run-state" className="font-medium">{r.state?.name ?? "No state"}</span></p>
          <p className="text-muted-foreground">Started <RelativeTime iso={r.startedAt} /> · last activity <RelativeTime iso={r.updatedAt} /></p>
          {r.tableId && r.rowId && (
            <p><Link className="text-primary hover:underline" href={opsRowLink(seg, r.tableId, r.rowId)}>Open the record</Link></p>
          )}
        </section>

        <section aria-label="Actions">
          <h2 className={cn(sectionTitleClass, "mb-2")}>Actions</h2>
          {r.status !== "running" ? (
            <p className="text-sm text-muted-foreground">This run is {r.status}.</p>
          ) : available.isPending ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : (available.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">No actions available to you.</p>
          ) : bound && row.isError ? (
            <p role="alert" className="text-sm text-destructive">The record this run belongs to could not be loaded, so actions are unavailable.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {(available.data ?? []).map((t) => (
                <Button key={t.key} size="sm" variant="outline" disabled={rowPending} onClick={() => setActing(t)}>{t.name}</Button>
              ))}
            </div>
          )}
        </section>

        <section aria-label="Timeline">
          <h2 className={cn(sectionTitleClass, "mb-2")}>Timeline</h2>
          <TimelineList history={r.history} names={names} transitionNames={transitionNames} />
        </section>

        <section aria-label="Context">
          <h2 className={cn(sectionTitleClass, "mb-2")}>Context</h2>
          {Object.keys(r.context).length === 0 ? (
            <p className="text-sm text-muted-foreground">Empty.</p>
          ) : (
            <dl className="grid grid-cols-[minmax(0,40%)_minmax(0,1fr)] sm:grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              {Object.entries(r.context).map(([k, v]) => {
                const { text, href } = contextValue(v);
                return (
                  <React.Fragment key={k}>
                    <dt className="text-muted-foreground">{humanizeKey(k)}</dt>
                    <dd className="min-w-0 break-words">
                      {href ? <a className="text-primary hover:underline" href={href} target="_blank" rel="noreferrer">{text}</a> : text}
                    </dd>
                  </React.Fragment>
                );
              })}
            </dl>
          )}
        </section>
      </div>
      {acting && (
        <TakeActionDialog
          run={r}
          transition={acting}
          row={bound ? row.data?.row : null}
          workspaceId={workspaceId}
          onDone={(committed) => {
            setActing(null);
            if (committed) void queryClient.invalidateQueries({ queryKey: tk.run(runId) });
          }}
        />
      )}
    </div>
  );
}
