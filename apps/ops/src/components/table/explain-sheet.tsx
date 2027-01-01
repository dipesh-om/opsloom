"use client";

// Explain in the ops grid: why a calculated cell has its value, read-only. A small copy of the builder's explain sheet and
// trace view (no rule links, no editing, nothing that needs `manage_rules`): the route only needs view on the row and
// the column. It shows the server's answer as it is: a hidden input stays a name, and a trace the server cut back (some
// input hidden) shows only its value and errors. The cell decoration adds the Explain action and the `ruleIssues` marker.
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { InfoIcon, TriangleAlertIcon } from "lucide-react";
import type { ColumnDTO, RowDTO, RuleExplainDTO, RuleExplainRequest } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@wb/ui/components/context-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@wb/ui/components/sheet";
import { cn } from "@wb/ui/lib/utils";
import { useOps } from "@/components/ops-context";
import { explainErrorText, explainInputs, showValue, traceWithheld, visibleTrace } from "@wb/core/rules/explain-model";
import { TraceView } from "@wb/core/rules/trace-view";
import { cellIssues, issuesBlock, isRightAligned } from "./explain-model.ts";
import { sectionTitleClass } from "@wb/ui/lib/typography";

function ExplainResult({ result }: { result: RuleExplainDTO }) {
  const inputs = explainInputs(result);
  const matches = result?.matchesStored === true;
  return (
    <div className="space-y-4" data-testid="explain-result">
      <p data-testid="explain-stored" data-matches={matches} className="text-sm">
        Stored value <code className="font-mono">{showValue(result?.stored)}</code>{" "}
        <span className={matches ? "text-muted-foreground" : "text-destructive"}>{matches ? "matches the rule's result." : "differs from the rule's result."}</span>
      </p>
      {result?.staleReason === "locked_stale" ? (
        <p className="text-xs text-muted-foreground">The record&apos;s workflow state locks this value, so a recompute left it as it was.</p>
      ) : null}
      <section className="space-y-1">
        <h4 className={sectionTitleClass}>Inputs</h4>
        {inputs.length === 0 ? <p className="text-xs text-muted-foreground">No inputs.</p> : null}
        <ul className="space-y-1 text-xs">
          {inputs.map((i, n) => (
            <li key={`${i.name}:${n}`} data-testid="explain-input" data-hidden={i.hidden} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono">{i.name}</span>
              {i.hidden ? <span className="text-muted-foreground">hidden from you</span> : (
                <>
                  <code className="font-mono">{i.value}</code>
                  <span className="text-muted-foreground">{i.origin}</span>
                </>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section className="space-y-1">
        <h4 className={sectionTitleClass}>How it was worked out</h4>
        {traceWithheld(result) ? <p className="text-xs text-muted-foreground">Some inputs are hidden from you, so only the result is shown.</p> : null}
        <TraceView trace={visibleTrace(result)} />
      </section>
    </div>
  );
}

/** Asks the explain route once per opening (never cached: the answer follows the row and the rules in force). */
export function ExplainSheet({ request, label, onClose }: { request: RuleExplainRequest | null; label?: string; onClose: () => void }) {
  const platform = usePlatform();
  const { workspaceId } = useOps();
  // keep the last request rendered while the sheet slides out, so it never goes blank mid-animation
  const [shown, setShown] = React.useState<{ request: RuleExplainRequest; label?: string } | null>(null);
  if (request && (shown?.request !== request || shown.label !== label)) setShown({ request, label });
  const current = request ?? shown?.request ?? null;
  const currentLabel = request ? label : shown?.label;
  const explain = useQuery({
    queryKey: ["ops-rule-explain", workspaceId, current?.tableId, current?.rowId, current?.columnKey],
    queryFn: () => platform.post<RuleExplainDTO>(`/v1/workspaces/${workspaceId}/rules/explain`, current),
    enabled: request !== null,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  return (
    <Sheet open={request !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg" data-testid="explain-sheet">
        <SheetHeader>
          <SheetTitle>Explain value</SheetTitle>
          <SheetDescription>{current ? `${currentLabel ?? current.columnKey}, this row` : "No cell chosen."}</SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-4">
          {explain.isPending && current ? <p className="text-xs text-muted-foreground">Loading…</p> : null}
          {explain.isError ? <p role="alert" data-testid="explain-error" className="text-xs text-destructive">{explainErrorText(explain.error)}</p> : null}
          {explain.data ? <ExplainResult result={explain.data} /> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/**
 * A grid cell's rule decorations: a marker for the row's issues on this cell (as the server returned them), and on a
 * calculated column the Explain action (a small button and a right-click item). `onExplain` absent: marker only.
 */
export function ExplainCell({ row, column, content, onExplain }: { row: RowDTO; column: ColumnDTO; content: React.ReactNode; onExplain?: (r: RuleExplainRequest, label: string) => void }) {
  const issues = cellIssues(row, column.key);
  // a button, not a bare icon: tap or Enter opens the messages (a `title` alone is invisible on touch and to the keyboard)
  const marker = issues.length > 0 && (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={issues.length === 1 ? "Rule issue" : `${issues.length} rule issues`}
          data-testid="cell-rule-issue"
          data-codes={issues.map((i) => i.code).join(" ")}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm hover:bg-accent pointer-coarse:size-9"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <TriangleAlertIcon className={cn("size-3.5", issuesBlock(issues) ? "text-destructive" : "text-warning-foreground")} />
        </button>
      </PopoverTrigger>
      {/* portaled, but React events still bubble to the cell: a click on the text must not open the row or an editor */}
      <PopoverContent className="w-72 space-y-1 text-sm" data-testid="cell-rule-issue-messages" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        {issues.map((i, n) => <p key={n}>{i.message}</p>)}
      </PopoverContent>
    </Popover>
  );
  if (!column.calc || !onExplain) return marker ? <>{content}{marker}</> : content;
  const explain = () => onExplain({ tableId: column.tableId, rowId: row.id, columnKey: column.key }, column.label);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <span className="flex min-w-0 flex-1 items-center gap-1.5" data-testid="calc-cell">
          <span className={cn("flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden", isRightAligned(column.type) && "justify-end text-right tabular-nums")}>{content}</span>
          {marker}
          <button
            type="button"
            aria-label={`Explain ${column.label}`}
            title="Explain this value"
            data-testid="cell-explain"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground pointer-coarse:size-9"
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
