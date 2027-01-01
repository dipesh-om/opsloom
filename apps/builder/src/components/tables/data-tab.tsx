"use client";

import * as React from "react";
import { InfoIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import type { ColumnDTO, RowDTO, RuleExplainRequest, RuleIssue, TableDTO } from "@wb/types";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@wb/ui/components/context-menu";
import { cn } from "@wb/ui/lib/utils";
import { TableGrid, useTableState, type StateChangeOptions } from "@wb/core/table-grid";
import type { TableViewState } from "@wb/core/table-grid/state";
import { useWorkspace } from "@/lib/workspace";
import { opsRecordUrl } from "@/components/runs/ops-link";
import { ExplainSheet } from "@/components/rules/explain-sheet";
import { GridHost } from "./grid-host";

/** The row's rule issues that belong to a cell: its own calc's, and the checks that name or read the column. */
function issuesOf(row: RowDTO, columnKey: string): RuleIssue[] {
  const all = Array.isArray(row.ruleIssues) ? row.ruleIssues : [];
  return all.filter((i) => (i.kind === "calc" && i.key === columnKey) || (i.kind === "check" && Array.isArray(i.columns) && i.columns.includes(columnKey)));
}

/**
 * A cell's rule decorations: a marker when the row has issues for it, and on a calculated column the "Explain" action
 * (a right-click menu item and a small button) that opens the explain sheet. Explain shows only what the server's explain
 * route returns: an input from a column the viewer cannot read comes back named and marked hidden, never valued.
 */
function RuleCell({ row, column, content, onExplain }: { row: RowDTO; column: ColumnDTO; content: React.ReactNode; onExplain: (r: RuleExplainRequest) => void }) {
  const issues = issuesOf(row, column.key);
  const blocking = issues.some((i) => i.kind === "calc" ? i.code !== "computing" && i.code !== "locked_stale" : i.severity === "block");
  const marker = issues.length > 0 && (
    <span
      role="img"
      aria-label={`Rule issue: ${issues.map((i) => i.message).join("; ")}`}
      title={issues.map((i) => i.message).join("\n")}
      data-testid="cell-rule-issue"
      data-codes={issues.map((i) => i.code).join(" ")}
      className="inline-flex shrink-0"
    >
      <TriangleAlertIcon className={cn("size-3.5", blocking ? "text-destructive" : "text-warning")} />
    </span>
  );
  if (!column.calc) {
    return marker ? <>{content}{marker}</> : content;
  }
  const explain = () => onExplain({ tableId: column.tableId, rowId: row.id, columnKey: column.key });
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <span className="flex min-w-0 flex-1 items-center gap-1.5" data-testid="calc-cell">
          <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">{content}</span>
          {marker}
          <button
            type="button"
            aria-label={`Explain ${column.label}`}
            title="Explain this value"
            data-testid="cell-explain"
            className="shrink-0 rounded-sm p-0.5 text-muted-foreground opacity-60 hover:bg-accent hover:opacity-100"
            onClick={(e) => {
              e.stopPropagation();
              explain();
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <InfoIcon className="size-3.5" />
          </button>
        </span>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem data-testid="cell-explain-menu" onSelect={explain}>
          Explain this value
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * The table's Data tab: the shared grid of `@wb/core/table-grid`, nothing else. Filters, sort, search, views and layout
 * persist in the URL and the caller's saved state (`'url+user'`), the same as in ops. What the caller may do comes from
 * `GET /v1/tables/:id/my-access`, which the grid reads itself (no access prop is derived here). A row opens in the ops
 * record page in a new tab. With `?as=` set the designer shows the read-only "View as" preview (`ViewAsView`) in place of this tab, so this
 * component never renders a subject's rows.
 */
export function DataTab({ table }: { table: TableDTO }) {
  return (
    <GridHost>
      <DataTabInner key={table.id} table={table} />
    </GridHost>
  );
}

function DataTabInner({ table }: { table: TableDTO }) {
  const { wsId, workspace } = useWorkspace();
  const { state, setState, ready, notice, dismissNotice } = useTableState(table.id, { persist: "url+user" });
  const onStateChange = React.useCallback((next: TableViewState, o?: StateChangeOptions) => setState(next, o), [setState]);
  const seg = workspace.slug ?? wsId;
  const open = React.useCallback(
    (rowId: string) => {
      const url = opsRecordUrl(seg, { tableId: table.id, rowId });
      if (url) window.open(url, "_blank", "noopener,noreferrer");
    },
    [seg, table.id],
  );
  const rowHref = React.useCallback((t: string, r: string) => opsRecordUrl(seg, { tableId: t, rowId: r }) ?? "#", [seg]);
  const [explain, setExplain] = React.useState<RuleExplainRequest | null>(null);
  const decorateCell = React.useCallback(
    (row: RowDTO, column: ColumnDTO, content: React.ReactNode) => <RuleCell row={row} column={column} content={content} onExplain={setExplain} />,
    [],
  );
  return (
    <div className="flex min-h-[28rem] flex-col" data-testid="data-tab">
      {notice && (
        <div role="status" className="mb-2 flex items-center gap-2 rounded-md border bg-muted px-3 py-1.5 text-sm">
          <span>{notice}</span>
          <button type="button" aria-label="Dismiss notice" className="rounded-sm p-0.5 text-muted-foreground hover:bg-accent" onClick={dismissNotice}>
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}
      {ready ? (
        <TableGrid tableId={table.id} state={state} onStateChange={onStateChange} readOnly={!!table.archivedAt} onOpenRow={open} rowHref={rowHref} decorateCell={decorateCell} />
      ) : (
        <p className="text-sm text-muted-foreground">Loading…</p>
      )}
      <ExplainSheet request={explain} open={explain !== null} onOpenChange={(o) => !o && setExplain(null)} />
    </div>
  );
}
