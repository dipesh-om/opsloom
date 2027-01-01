"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { EllipsisIcon } from "lucide-react";
import type { ColumnDTO, RowDTO, TableWorkflowDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { usePlatform } from "../platform/react";
import { actionKey, moreGroups, rowActions, type ActionGroup, type ActionItem } from "./action-column";
import { invalidateGroups } from "./group-cache";
import { tk } from "./keys";
import { invalidateMyTasks } from "./tasks-cache";
import { useTableMeta } from "./use-table-query";
import { actionLayout, type ActionLayout } from "./waiting";
import { useWaiting } from "./waiting-context";

/** More actions' width before it is measured (an icon button, `size-7`). */
const MORE_WIDTH = 28;

export interface ActionCellProps {
  tableId: string;
  row: RowDTO;
  /** The table's status columns in column order. */
  statusColumns: readonly ColumnDTO[];
  workflows: readonly TableWorkflowDTO[];
  /** Workflows the reader may start (from the table access the grid already loads). */
  startable: readonly string[];
}

/**
 * The Action column's cell: the row's main action as a named button plus "More actions" for the rest (the other transitions, optional
 * ones too, and a Start of another status column). Where nothing can be done it is empty. A name too long for the cell is cut with an
 * ellipsis (the full name is the title); only a cell that leaves the button under 64 px shows ONE menu button holding every action, the
 * main one first.
 */
export function ActionCell({ tableId, row, statusColumns, workflows, startable }: ActionCellProps) {
  const waiting = useWaiting();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const workspaceId = useTableMeta(tableId).data?.workspaceId;

  const actions = React.useMemo(
    () => rowActions({ row, columns: statusColumns, bindings: workflows, find: (r, c) => waiting?.find(r, c), tasksLoaded: !!waiting?.tasksLoaded, startable }),
    [row, statusColumns, workflows, waiting, startable],
  );
  const { main } = actions;
  const more = moreGroups(actions);
  const moreCount = more.reduce((n, g) => n + g.items.length, 0);

  const startingRef = React.useRef(false);
  const [starting, setStarting] = React.useState(false);
  const startRun = async (columnId: string) => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      await platform.post(`/v1/tables/${tableId}/rows/${row.id}/runs/${columnId}`, { input: {} });
      toast.success("Started");
      void queryClient.invalidateQueries({ queryKey: tk.rows(tableId) });
      invalidateGroups(queryClient, tableId);
      void queryClient.invalidateQueries({ queryKey: tk.row(tableId, row.id) });
      void invalidateMyTasks(queryClient, workspaceId);
      if (workspaceId) void queryClient.invalidateQueries({ queryKey: tk.recentRuns(workspaceId) });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start");
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };
  const run = (it: ActionItem) => (it.kind === "start" ? void startRun(it.columnId) : waiting?.take(it.task, it.transition));
  const name = (it: ActionItem) => (it.kind === "start" ? it.name : it.transition.name);

  const target = row.displayId ? ` on ${row.displayId}` : "";
  const stop = { onClick: (e: React.SyntheticEvent) => e.stopPropagation(), onDoubleClick: (e: React.SyntheticEvent) => e.stopPropagation(), onKeyDown: (e: React.KeyboardEvent) => e.stopPropagation() };

  // `w-full`: the fit test reads this span's width, which must be what the CELL offers, not what the span holds.
  // The button shrinks and cuts its name by CSS (`min-w-0`, `truncate`); the cell is measured only for two things the CSS cannot say: the
  // cell is too narrow for a useful cut name (one menu), and the name IS cut (the `title` with the full name). Both come from the cell width
  // and the controls' widths alone (`actionLayout`), so one pass settles and a resize cannot toggle them back and forth.
  const box = React.useRef<HTMLSpanElement>(null);
  const moreWidth = React.useRef(MORE_WIDTH);
  const nameWidths = React.useRef<{ key: string; width: number } | null>(null);
  const [layout, setLayout] = React.useState<ActionLayout>("full");
  const fitKey = main ? `${actionKey(main)}:${moreCount}` : "";
  const menuOnly = layout === "menu";
  React.useLayoutEffect(() => {
    const el = box.current;
    if (!el || !fitKey) return;
    const measure = () => {
      const more = el.querySelector<HTMLElement>("[data-more-control]");
      if (more) moreWidth.current = more.offsetWidth;
      const label = el.querySelector<HTMLElement>("[data-action-label]");
      const button = label?.parentElement;
      // the button's width with the whole name: the text's full width plus what the button adds around it. One menu has no button to
      // measure: the width last measured for this action stands (unknown: too wide), so the answer is the same whichever way the cell came here.
      if (label && button) nameWidths.current = { key: fitKey, width: label.scrollWidth + (button.offsetWidth - label.clientWidth) };
      const nameWidth = nameWidths.current?.key === fitKey ? nameWidths.current.width : Number.POSITIVE_INFINITY;
      setLayout(actionLayout({ cellWidth: el.clientWidth, nameWidth, moreWidth: moreCount > 0 ? moreWidth.current : 0 }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitKey, moreCount, menuOnly]);

  if (!main) return null;

  const items = (groups: ActionGroup[]) =>
    groups.map((g, gi) => (
      <React.Fragment key={g.columnId}>
        {gi > 0 && <DropdownMenuSeparator />}
        {g.label && <DropdownMenuLabel>{g.label}</DropdownMenuLabel>}
        {g.items.map((it) => (
          <DropdownMenuItem key={actionKey(it)} disabled={starting && it.kind === "start"} onSelect={() => run(it)}>
            {name(it)}
          </DropdownMenuItem>
        ))}
      </React.Fragment>
    ));
  const menu = (groups: ActionGroup[], controlProps: { "data-more-control"?: true; className: string }) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="icon-sm" aria-label={`More actions${target}`} {...controlProps} {...stop}>
          <EllipsisIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
        {items(groups)}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const label = name(main);
  return (
    <span ref={box} className="flex w-full min-w-0 items-center gap-1" data-testid="action-cell">
      {menuOnly
        ? menu(actions.groups, { className: "shrink-0 pointer-coarse:size-11" })
        : (
          <>
            <Button
              type="button"
              variant="default"
              size="sm"
              className="min-w-0 shrink pointer-coarse:h-11"
              disabled={starting && main.kind === "start"}
              aria-label={`${label}${target}`}
              title={layout === "cut" ? label : undefined}
              {...stop}
              onClick={(e) => {
                e.stopPropagation();
                run(main);
              }}
            >
              <span data-action-label className="min-w-0 truncate">{label}</span>
            </Button>
            {moreCount > 0 && menu(more, { "data-more-control": true, className: "shrink-0 pointer-coarse:size-11" })}
          </>
        )}
    </span>
  );
}
