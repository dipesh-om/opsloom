"use client";

import * as React from "react";
import { AlertCircleIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { fieldRules } from "../../logic/types";
import { useFormRuntime } from "../form-runtime";
import { actionPanelState, loadPanelSource, updatedText, type PanelState } from "../panel-view";
import type { FieldWidgetProps } from "../types";

/**
 * panel: a read-only card of a linked record, a related view or a form action's result. Value-less like `display`:
 * nothing is read from or written to the form. Action results live in the runner (`actions.results`), never in the form.
 */
export function PanelField({ field, id }: FieldWidgetProps) {
  const rt = useFormRuntime();
  const { source, columns, refresh } = fieldRules(field);
  const [loaded, setLoaded] = React.useState<PanelState>({ kind: "loading" });
  const colsKey = JSON.stringify(columns ?? null);
  const sourceKey = JSON.stringify(source ?? null);
  const readsData = source !== undefined && source.kind !== "action";
  const data = rt?.panelData;

  const load = React.useCallback(() => {
    if (!source || source.kind === "action") return;
    let live = true;
    setLoaded({ kind: "loading" });
    void loadPanelSource(source, columns, data).then((s) => live && setLoaded(s));
    return () => {
      live = false;
    };
    // sourceKey/colsKey stand for source/columns (their identity changes with every definition render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, colsKey, data]);
  React.useEffect(() => (readsData ? load() : undefined), [readsData, load]);

  if (!source) return null;
  const state: PanelState = source.kind === "action" && rt ? actionPanelState(source, rt.actions.results, rt.actions.status) : loaded;
  const running = state.kind === "loading";
  const onRefresh = source.kind === "action" ? () => void rt?.actions.run(source.action) : load;

  return (
    <div id={id} data-panel={source.kind} className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
      {state.kind === "loading" && (
        <p className="flex items-center gap-2 text-muted-foreground" role="status">
          <Loader2Icon className="size-3.5 animate-spin" /> Loading…
        </p>
      )}
      {state.kind === "empty" && <p className="text-muted-foreground">{state.message}</p>}
      {state.kind === "error" && (
        <p className="flex items-center gap-1.5 text-destructive" role="status" data-panel-error>
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span className="truncate">{state.message}</span>
        </p>
      )}
      {state.kind === "pairs" && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
          {state.pairs.map((p) => (
            <React.Fragment key={p.label}>
              <dt className="text-muted-foreground">{p.label}</dt>
              <dd className="min-w-0 break-words">{p.value}</dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {state.kind === "table" && (
        <Table>
          <TableHeader>
            <TableRow>
              {state.columns.map((c) => (
                <TableHead key={c.key}>{c.label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {state.rows.map((r, i) => (
              <TableRow key={i}>
                {r.map((cell, j) => (
                  <TableCell key={j}>{cell}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {(refresh || ((state.kind === "pairs" || state.kind === "table") && state.at)) && (
        <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          {(state.kind === "pairs" || state.kind === "table") && state.at ? <span data-panel-updated>{updatedText(state.at)}</span> : null}
          {refresh && (
            <Button type="button" size="xs" variant="ghost" disabled={running} onClick={onRefresh} data-panel-refresh>
              <RefreshCwIcon /> Refresh
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
