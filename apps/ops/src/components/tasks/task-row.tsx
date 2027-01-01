"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import type { AvailableTransitionDTO, RowDetailDTO, RowDTO, RunSummaryDTO, TaskDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import { tk, TakeActionDialog } from "@wb/core/table-grid";
import { runHref } from "@wb/core/runs/tasks-runs";
import { useOps } from "@/components/ops-context";
import { RelativeTime } from "@/components/relative-time";

/** One waiting task: the record (or run) it is about, where it waits, and a button per transition the person may take. Shared by My tasks and Home. */
export function TaskRow({ task: t, seg, onTake }: { task: TaskDTO; seg: string; onTake(task: TaskDTO, transition: AvailableTransitionDTO): void }) {
  const blocked = Boolean(t.run.tableId && t.run.rowId && !t.row);
  const whyId = `task-why-${t.run.id}`;
  return (
    <li data-testid="task-item" data-run-id={t.run.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1">
        <Link href={runHref(seg, t.run)} prefetch={false} className="-my-0.5 flex items-center py-0.5 font-medium text-primary hover:underline pointer-coarse:my-0 pointer-coarse:min-h-11 pointer-coarse:py-0">
          <span className="truncate">{t.row?.title ?? `${t.run.workflowName} #${t.run.runNo}`}</span>
        </Link>
        <span className="text-xs text-muted-foreground">
          {t.run.workflowName} · {t.run.state?.name ?? "No state"} · waiting <RelativeTime iso={t.run.updatedAt} />
        </span>
      </div>
      <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap">
        {t.transitions.map((tr) => (
          <Button key={tr.key} variant="outline" className="max-sm:h-11 max-sm:w-full" disabled={blocked} aria-describedby={blocked ? whyId : undefined}
            onClick={() => onTake(t, tr)}>
            {tr.name}
          </Button>
        ))}
      </div>
      {blocked && <p id={whyId} className="w-full text-xs text-muted-foreground">You cannot open the record this task belongs to.</p>}
    </li>
  );
}

/** The take-action logic of a task list: loads the record (when there is one), then opens `TakeActionDialog`; `dialog` is rendered once by the page. */
export function useTakeTask() {
  const { workspaceId } = useOps();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [acting, setActing] = React.useState<{ run: RunSummaryDTO; transition: AvailableTransitionDTO; row: RowDTO | null } | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const take = async (task: TaskDTO, transition: AvailableTransitionDTO) => {
    setError(null);
    // A standalone run has no record: act on it inline, without a row.
    if (!task.run.tableId || !task.run.rowId) {
      setActing({ run: task.run, transition, row: null });
      return;
    }
    if (!task.row) return;
    try {
      const detail = await queryClient.fetchQuery({
        queryKey: tk.row(task.run.tableId, task.row.id),
        queryFn: () => platform.get<RowDetailDTO>(`/v1/tables/${task.run.tableId}/rows/${task.row!.id}`),
        staleTime: 0,
      });
      setActing({ run: task.run, transition, row: detail.row });
    } catch (e) {
      setError(e instanceof Error ? e.message : "The record could not be loaded");
    }
  };

  const dialog = acting ? (
    <TakeActionDialog
      run={acting.run}
      transition={acting.transition}
      row={acting.row}
      workspaceId={workspaceId}
      onDone={(committed) => {
        setActing(null);
        if (committed) for (const queryKey of [tk.myTasks(workspaceId), tk.recentRuns(workspaceId), tk.slaRuns(workspaceId)]) void queryClient.invalidateQueries({ queryKey });
      }}
    />
  ) : null;
  return { acting, error, take, dialog };
}
