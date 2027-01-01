"use client";

import * as React from "react";
import { invalidateMyTasks } from "./tasks-cache";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronDownIcon } from "lucide-react";
import type { AvailableTransitionDTO, ColumnDTO, RowDetailDTO, RowDTO, RunSummaryDTO, TableWorkflowDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { ChoicePill } from "./choice-pill";
import { usePlatform } from "../platform/react";
import { tk } from "./keys";
import { invalidateGroups } from "./group-cache";
import { canStart } from "./start-policy";
import { TakeActionDialog } from "./take-action-dialog";
import { useTableMeta } from "./use-table-query";
import { statusCellControls } from "./action-column";
import { useWaiting } from "./waiting-context";

export const NOT_STARTED = "Not started";

/** The state pill: label and colour from the column's choices; no state yet reads "Not started". */
export function StatusPill({ column, state }: { column: ColumnDTO; state: string | null }) {
  if (state === null || state === "") return <Badge variant="outline" className="min-w-0 shrink">{NOT_STARTED}</Badge>;
  const choice = column.options.choices?.find((c) => c.value === state);
  const label = choice?.label ?? state;
  // the label truncates (its full text in the title) so the controls beside the pill are never pushed out of the cell
  return (
    <ChoicePill color={choice?.color} className="min-w-0 shrink" title={label}>
      <span className="min-w-0 truncate">{label}</span>
    </ChoicePill>
  );
}

export interface StatusCellProps {
  table: { id: string; workflows: readonly TableWorkflowDTO[] };
  row: RowDTO;
  column: ColumnDTO;
  /** Pill only: no menu, so no Start or transition can be taken. */
  readOnly?: boolean;
}

/**
 * A status column's cell. On the ops table page (a waiting context) and read-only it is the pill alone: the actions are in the
 * grid's Action column. Elsewhere (the record page, the builder's preview) it is the pill plus a chevron menu of the transitions available now (or Start).
 */
export function StatusCell(props: StatusCellProps) {
  const waiting = useWaiting();
  if (statusCellControls({ waiting: !!waiting, readOnly: !!props.readOnly }) === "pill") return <StatusPill column={props.column} state={(props.row.values[props.column.key] as string | null | undefined) ?? null} />;
  return <StatusCellMenu {...props} />;
}

function StatusCellMenu({ table, row, column, readOnly = false }: StatusCellProps) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const state = (row.values[column.key] as string | null | undefined) ?? null;
  const binding = readOnly ? undefined : table.workflows.find((w) => w.statusColumnId === column.id);
  const workspaceId = useTableMeta(table.id).data?.workspaceId;
  const [open, setOpen] = React.useState(false);
  const [action, setAction] = React.useState<{ run: RunSummaryDTO; transition: AvailableTransitionDTO } | null>(null);

  // Fetched when the menu opens; the row query is shared with the record page.
  const detail = useQuery({
    queryKey: tk.row(table.id, row.id),
    enabled: open && !!binding,
    queryFn: () => platform.get<RowDetailDTO>(`/v1/tables/${table.id}/rows/${row.id}`),
  });
  const panel = detail.data?.statuses.find((s) => s.statusColumnId === column.id);
  const startable = detail.data?.access.startable;
  const run = panel && panel.run && panel.run.status === "running" ? panel.run : null;
  const available = run ? (panel?.available ?? []) : [];
  const start = panel !== undefined && canStart(binding, panel.run, panel.state, startable);

  const [starting, setStarting] = React.useState(false);
  const startingRef = React.useRef(false);
  const startRun = async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      await platform.post(`/v1/tables/${table.id}/rows/${row.id}/runs/${column.id}`, { input: {} });
      toast.success("Started");
      void queryClient.invalidateQueries({ queryKey: tk.rows(table.id) });
      invalidateGroups(queryClient, table.id);
      void queryClient.invalidateQueries({ queryKey: tk.row(table.id, row.id) });
      void invalidateMyTasks(queryClient, workspaceId);
      if (workspaceId) void queryClient.invalidateQueries({ queryKey: tk.recentRuns(workspaceId) });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start");
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  return (
    <span className="flex w-full min-w-0 items-center gap-1">
      <StatusPill column={column} state={state} />
      {binding && (
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Actions for ${column.label}${row.displayId ? ` on ${row.displayId}` : ""}`}
              className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent pointer-coarse:size-11"
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <ChevronDownIcon className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" onClick={(e) => e.stopPropagation()}>
            {detail.isPending && <div className="px-2 py-1.5 text-sm text-muted-foreground">Loading…</div>}
            {detail.isError && <div className="px-2 py-1.5 text-sm text-destructive">Could not load actions</div>}
            {available.map((t) => (
              <DropdownMenuItem key={t.key} onSelect={() => run && setAction({ run, transition: t })}>
                {t.name}
              </DropdownMenuItem>
            ))}
            {start && <DropdownMenuItem disabled={starting} onSelect={() => void startRun()}>Start</DropdownMenuItem>}
            {detail.isSuccess && available.length === 0 && !start && <div className="px-2 py-1.5 text-sm text-muted-foreground">No actions available</div>}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {action && <TakeActionDialog run={action.run} transition={action.transition} row={detail.data?.row ?? row} onDone={() => setAction(null)} />}
    </span>
  );
}

/** Reads the table's bindings from the table query, so the grid's cell renderer needs only the table id. */
export function StatusCellForTable({ tableId, row, column, readOnly }: { tableId: string; row: RowDTO; column: ColumnDTO; readOnly?: boolean }) {
  const meta = useTableMeta(tableId);
  if (!tableId || !meta.data) return <StatusPill column={column} state={(row.values[column.key] as string | null | undefined) ?? null} />;
  return <StatusCell table={{ id: tableId, workflows: meta.data.workflows }} row={row} column={column} readOnly={readOnly} />;
}
