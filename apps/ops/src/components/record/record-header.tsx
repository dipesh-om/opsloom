"use client";

import * as React from "react";
import { MoreHorizontalIcon } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { RowDetailDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { invalidateGroups, StatusCell, StatusPill, TakeActionDialog, tk, useMemberNames, useTableMeta } from "@wb/core/table-grid";
import { CopyButton } from "@wb/ui/blocks/copy-button";
import { Button } from "@wb/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { useOps } from "@/components/ops-context";
import { formatInstantDate, relativeTime } from "@wb/core/format";
import { useInvalidateRow } from "./collab-data";
import { FollowButton } from "./follow-button";
import { headerActions, type HeaderAction } from "./record-actions";

/** The record's title: the value of the table's title column, else its display id. */
function recordTitle(detail: Pick<RowDetailDTO, "row" | "columns">, titleColumnId: string | null | undefined): string {
  const key = detail.columns.find((c) => c.id === titleColumnId)?.key;
  const v = key ? detail.row.values[key] : null;
  return typeof v === "string" && v.trim() !== "" ? v : detail.row.displayId;
}

const createdFmt = formatInstantDate;

/**
 * The next transitions of a record, the same data for the header (from `lg`) and the action bar (below it): the first is
 * primary, the rest sit in a menu. Call it ONCE per record page and pass the result to both: `pending` lives here, so the
 * dialog (and what was typed in it) survives the page crossing 1024px. `dialog` is the take-action dialog while one is
 * open; render it once, at page level, never inside the header or the bar (each can unmount).
 * `loading` is true until the table's workflows are known, when the bar already holds its place.
 */
export function useRecordActions({ tableId, detail, readOnly = false }: { tableId: string; detail: RowDetailDTO; readOnly?: boolean }) {
  const { workspaceId } = useOps();
  const platform = usePlatform();
  const qc = useQueryClient();
  const meta = useTableMeta(tableId);
  const invalidate = useInvalidateRow(tableId, detail.row.id);
  const [pending, setPending] = React.useState<Extract<HeaderAction, { kind: "transition" }> | null>(null);
  const [starting, setStarting] = React.useState(false);
  const startingRef = React.useRef(false);
  const actions = readOnly || !meta.data ? [] : headerActions(detail, meta.data.workflows);

  const start = async (statusColumnId: string) => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      await platform.post(`/v1/tables/${tableId}/rows/${detail.row.id}/runs/${statusColumnId}`, { input: {} });
      toast.success("Started");
      void invalidate();
      void qc.invalidateQueries({ queryKey: tk.rows(tableId) });
      invalidateGroups(qc, tableId);
      void qc.invalidateQueries({ queryKey: tk.myTasks(workspaceId) });
      void qc.invalidateQueries({ queryKey: tk.recentRuns(workspaceId) });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start");
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };
  const take = (a: HeaderAction) => (a.kind === "start" ? void start(a.statusColumnId) : setPending(a));
  const [primary, ...rest] = actions;
  const dialog = pending && !readOnly ? <TakeActionDialog run={pending.run} transition={pending.transition} row={detail.row} onDone={() => setPending(null)} /> : null;
  return { primary, rest, starting, take, dialog, loading: !readOnly && meta.isPending };
}

export type RecordActions = ReturnType<typeof useRecordActions>;

/** The "More actions" menu: every action but the first. Nothing when there is none. */
export function MoreActionsMenu({ rest, starting, take }: Pick<RecordActions, "rest" | "starting" | "take">) {
  if (rest.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="icon-sm" aria-label="More actions">
          <MoreHorizontalIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {rest.map((a) => (
          <DropdownMenuItem key={a.id} disabled={starting} onSelect={() => take(a)}>
            {a.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The first action as the primary button. */
export function PrimaryActionButton({ primary, starting, take }: Pick<RecordActions, "primary" | "starting" | "take">) {
  if (!primary) return null;
  return (
    <Button type="button" size="sm" disabled={starting} onClick={() => take(primary)}>
      {primary.label}
    </Button>
  );
}

/**
 * Display id, title, one pill per visible status column (pill only: transitions are the header buttons), the meta line
 * and, on the right, the next transitions (the first is primary, the rest sit in a menu), Follow and Copy link. `actions`
 * is the page's one `useRecordActions`; left out below `lg`, where the action bar carries them.
 */
export function RecordHeader({ tableId, detail, detailKey, readOnly = false, actions }: { tableId: string; detail: RowDetailDTO; detailKey: readonly unknown[]; readOnly?: boolean; actions?: RecordActions }) {
  const { workspaceId } = useOps();
  const meta = useTableMeta(tableId);
  const names = useMemberNames(workspaceId);
  const title = recordTitle(detail, meta.data?.titleColumnId);
  const statusColumns = detail.columns
    .filter((c) => c.type === "status" && c.deletedAt === null && detail.access.columns[c.key] !== "hidden")
    .sort((a, b) => a.position - b.position);
  const who = (id: string | null) => (id ? (names?.get(id) ?? "someone") : "the system");
  const assigned = [...new Set(detail.assignees.map((a) => names?.get(a.userId)).filter((n): n is string => !!n))];

  return (
    <header data-testid="record-header" className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b px-4 py-3">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span data-testid="record-display-id" className="font-mono text-sm text-muted-foreground">
            {detail.row.displayId}
          </span>
          <h1 data-testid="record-title" className="min-w-0 break-words text-lg font-semibold">
            {title}
          </h1>
          <div data-testid="record-status-pills" className="flex flex-wrap items-center gap-2">
            {statusColumns.map((c) => (
              <span key={c.id} data-status-column={c.key} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {statusColumns.length > 1 && c.label}
                {meta.data ? (
                  <StatusCell table={{ id: tableId, workflows: meta.data.workflows }} row={detail.row} column={c} readOnly />
                ) : (
                  <StatusPill column={c} state={(detail.row.values[c.key] as string | null | undefined) ?? null} />
                )}
              </span>
            ))}
          </div>
        </div>
        <p data-testid="record-meta" className="text-xs text-muted-foreground">
          {names && assigned.length > 0 && <>Assigned to {assigned.join(", ")} · </>}
          Created {createdFmt(detail.row.createdAt)}{names && <> by {who(detail.row.createdBy)}</>} · Updated {relativeTime(detail.row.updatedAt)}
        </p>
      </div>
      <div data-testid="record-actions" className="flex items-center gap-2">
        {actions && <MoreActionsMenu rest={actions.rest} starting={actions.starting} take={actions.take} />}
        <FollowButton tableId={tableId} rowId={detail.row.id} following={detail.following} detailKey={detailKey} disabled={readOnly} />
        <CopyButton text={() => window.location.href.split("#")[0]!} size="icon-sm" title="Copy link" />
        {actions && <PrimaryActionButton primary={actions.primary} starting={actions.starting} take={actions.take} />}
      </div>
    </header>
  );
}
