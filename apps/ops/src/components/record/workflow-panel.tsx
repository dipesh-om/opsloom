"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { ColumnDTO, RowDetailDTO, RunDetailDTO, RunSummaryDTO, StatusPanelDTO } from "@wb/types";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { usePlatform } from "@wb/core/platform/react";
import { StatusCell, tk, useMemberNames, useTableMeta } from "@wb/core/table-grid";
import { relativeTime } from "@wb/core/format";
import { RunStatusBadge } from "@/components/runs/run-bits";
import { TimelineList } from "@/components/runs/timeline-list";
import { useOps } from "@/components/ops-context";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { LowerSection } from "./lower-section";

/** One run's history (`GET /v1/runs/:runId`) as a timeline of stages, each with its post-action results. */
function RunTimeline({ run, names }: { run: RunSummaryDTO; names: Map<string, string> | undefined }) {
  const platform = usePlatform();
  // `updatedAt` is in the key so a transition (which refetches the row detail and its summary) refetches the history too.
  const q = useQuery({
    queryKey: [...tk.run(run.id), run.updatedAt, run.status] as const,
    queryFn: () => platform.get<RunDetailDTO>(`/v1/runs/${run.id}`),
  });
  if (q.isPending) return <p className="py-2 text-sm text-muted-foreground">Loading…</p>;
  if (q.isError) return <ErrorState variant="inline" title="The history could not be loaded" onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  return <TimelineList history={q.data.history} names={names} label={`History of run ${run.runNo}`} className="space-y-2 border-l py-2 pl-4" />;
}

function RunItem({ run, defaultOpen, names }: { run: RunSummaryDTO; defaultOpen: boolean; names: Map<string, string> | undefined }) {
  const [open, setOpen] = React.useState(defaultOpen);
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <li data-testid="run-item" data-run-id={run.id} data-run-status={run.status} className="rounded-md border px-3 py-1.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-0.5 text-left text-sm">
        <Chevron className="size-4 shrink-0" aria-hidden />
        <span className="font-medium">Run #{run.runNo}</span>
        <RunStatusBadge status={run.status} />
        <span className="text-xs text-muted-foreground">
          Started {relativeTime(run.startedAt)}{run.status !== "running" ? ` · ${run.status} ${relativeTime(run.updatedAt)}` : ""}
        </span>
      </button>
      {open && <RunTimeline run={run} names={names} />}
    </li>
  );
}

function WorkflowPanel({ tableId, detail, panel, column, readOnly }: { tableId: string; detail: RowDetailDTO; panel: StatusPanelDTO; column: ColumnDTO; readOnly: boolean }) {
  const { workspaceId } = useOps();
  const meta = useTableMeta(tableId);
  const names = useMemberNames(workspaceId);
  const name = panel.run?.workflowName ?? panel.runs[0]?.workflowName ?? column.label;
  const runs = [...panel.runs].sort((a, b) => b.runNo - a.runNo);
  return (
    <section role="region" aria-label={`Workflow ${name}`} data-status-column={column.key} className="space-y-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className={sectionTitleClass}>{name}</h3>
        <span className="text-xs text-muted-foreground">{column.label}</span>
        {meta.data && <StatusCell table={{ id: tableId, workflows: meta.data.workflows }} row={detail.row} column={column} readOnly={readOnly} />}
      </div>
      {runs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No runs yet.</p>
      ) : (
        <ul aria-label="Runs" className="space-y-1.5">
          {runs.map((r, i) => (
            <RunItem key={r.id} run={r} defaultOpen={i === 0} names={names} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** The Workflows section (closed until opened, so the run history is not fetched before): one panel per status column of the record (`RowDetailDTO.statuses`). */
export function WorkflowPanels({ tableId, detail, readOnly = false }: { tableId: string; detail: RowDetailDTO; readOnly?: boolean }) {
  const panels = detail.statuses.flatMap((s) => {
    const column = detail.columns.find((c) => c.id === s.statusColumnId);
    return column && detail.access.columns[column.key] !== "hidden" ? [{ s, column }] : [];
  });
  if (panels.length === 0) return null;
  return (
    <LowerSection title="Workflows" testId="workflows-panel" className="px-4 pb-3">
      {panels.map(({ s, column }) => (
        <WorkflowPanel key={s.statusColumnId} tableId={tableId} detail={detail} panel={s} column={column} readOnly={readOnly} />
      ))}
    </LowerSection>
  );
}
