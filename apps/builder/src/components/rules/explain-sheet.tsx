"use client";

// Explain: why a calculated cell has its value. A Sheet with the rule trace (`TraceView`) and where each input came from.
// `ExplainSheet` opens for one request (step 4 opens it from grid cells); `ExplainForm` asks for a row id on the rule page.
// Every field of the answer is read defensively.
import * as React from "react";
import type { RuleExplainDTO, RuleExplainRequest } from "@wb/types";
import { isUuid } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@wb/ui/components/sheet";
import { useExplain } from "@/lib/rules-api";
import { calcPickerMode } from "./compare-model.ts";
import { CalcColumnPicker, isCalcColumn, useTableColumns, useWorkspaceTables } from "./table-pick";
import { explainErrorText, originText, showValue, traceWithheld, visibleTrace } from "@wb/core/rules/explain-model";
import { TraceView } from "@wb/core/rules/trace-view";
import { isRecord } from "@wb/types";
import { sectionTitleClass } from "@wb/ui/lib/typography";


export function ExplainResult({ result }: { result: RuleExplainDTO }) {
  const inputs: Record<string, unknown>[] = Array.isArray(result?.inputs) ? result.inputs.filter(isRecord) : [];
  return (
    <div className="space-y-4" data-testid="rule-explain-result">
      <p data-testid="rule-explain-stored" data-matches={result?.matchesStored === true} className="text-sm">
        Stored value <code className="font-mono">{showValue(result?.stored)}</code>{" "}
        <span className={result?.matchesStored === true ? "text-muted-foreground" : "text-destructive"}>{result?.matchesStored === true ? "matches the rule's result." : "differs from the rule's result."}</span>
      </p>
      {result?.staleReason === "locked_stale" ? (
        <p className="text-xs text-muted-foreground" data-testid="rule-explain-stale">
          The record&apos;s workflow state locks this value, so a recompute left it as it was.
        </p>
      ) : null}
      <section className="space-y-1">
        <h4 className={sectionTitleClass}>Inputs</h4>
        {inputs.length === 0 ? <p className="text-xs text-muted-foreground">No inputs.</p> : null}
        <ul className="space-y-1 text-xs">
          {inputs.map((i, n) => (
            <li key={`${String(i.name)}:${n}`} data-testid="rule-explain-input" data-hidden={i.hidden === true} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono">{String(i.name)}</span>
              {i.hidden === true ? <span className="text-muted-foreground">hidden from you</span> : (
                <>
                  <code className="font-mono">{showValue(i.value)}</code>
                  <span className="text-muted-foreground">{originText(i.origin)}</span>
                </>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section className="space-y-1">
        <h4 className={sectionTitleClass}>Trace</h4>
        {traceWithheld(result) ? (
          <p className="text-xs text-muted-foreground" data-testid="rule-explain-trace-withheld">
            Trace withheld: an input is hidden from you, so only the rule, date, value and errors are shown.
          </p>
        ) : null}
        <TraceView trace={visibleTrace(result)} />
      </section>
    </div>
  );
}

/** Runs the explain request when opened and shows the answer. */
export function ExplainSheet({ request, open, onOpenChange }: { request: RuleExplainRequest | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const explain = useExplain();
  const { mutate, reset } = explain;
  React.useEffect(() => {
    if (open && request) mutate(request);
    else reset();
  }, [open, request, mutate, reset]);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg" data-testid="rule-explain-sheet">
        <SheetHeader>
          <SheetTitle>Explain value</SheetTitle>
          <SheetDescription>{request ? `Column ${request.columnKey}, row ${request.rowId}` : "No row chosen."}</SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-4">
          {explain.isPending ? <p className="text-xs text-muted-foreground">Loading...</p> : null}
          {explain.isError ? <p role="alert" data-testid="rule-explain-error" className="text-xs text-destructive">{explainErrorText(explain.error)}</p> : null}
          {explain.data ? <ExplainResult result={explain.data} /> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** The rule page's way in: a table, a calculated column and a row id. `tableId` is shared with the page (it also supplies called rules). */
export function ExplainForm({ tableId, onTableChange }: { tableId: string; onTableChange: (id: string) => void }) {
  const { tables, query: modules } = useWorkspaceTables();
  const { columns, loaded } = useTableColumns(tableId);
  const calc = columns.filter(isCalcColumn);
  const [columnKey, setColumnKey] = React.useState("");
  const [rowId, setRowId] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [request, setRequest] = React.useState<RuleExplainRequest | null>(null);
  const [open, setOpen] = React.useState(false);
  const mode = calcPickerMode(tableId, loaded, calc.length);
  const col = mode === "manual" ? columnKey.trim() : calc.some((c) => c.key === columnKey) ? columnKey : "";

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const id = rowId.trim();
    if (!tableId) return setError("Pick a table.");
    if (!col) return setError("Pick a calculated column.");
    if (!isUuid(id)) return setError("Enter a row id (a UUID).");
    setError(null);
    setRequest({ tableId, columnKey: col, rowId: id });
    setOpen(true);
  }

  return (
    <section data-testid="rule-explain" aria-label="Explain a row" className="space-y-2 rounded-md border p-3">
      <h3 className={sectionTitleClass}>Explain a row</h3>
      <form onSubmit={submit} className="space-y-2 text-xs">
        <div className="space-y-1">
          <Label htmlFor="explain-table" className="text-xs">Table</Label>
          <select id="explain-table" data-testid="rule-explain-table" className="h-8 w-full rounded-md border bg-background px-2 text-xs" value={tableId} onChange={(e) => { onTableChange(e.target.value); setColumnKey(""); }}>
            <option value="">Choose...</option>
            {tables.map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
          {modules.isError ? <p className="text-destructive">Tables could not be loaded.</p> : null}
        </div>
        <div className="space-y-1">
          <Label htmlFor="explain-column" className="text-xs">Calculated column</Label>
          <CalcColumnPicker id="explain-column" testId="rule-explain-column" mode={mode} calc={calc} value={mode === "manual" ? columnKey : col} disabled={!tableId} onChange={setColumnKey} className="h-8 w-full rounded-md border bg-background px-2 text-xs" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="explain-row" className="text-xs">Row id</Label>
          <Input id="explain-row" data-testid="rule-explain-row" className="h-8 font-mono text-xs" value={rowId} onChange={(e) => setRowId(e.target.value)} spellCheck={false} />
        </div>
        {error ? <p role="alert" data-testid="rule-explain-form-error" className="text-destructive">{error}</p> : null}
        <Button type="submit" size="sm" variant="outline" data-testid="rule-explain-run">Explain</Button>
        <p className="text-muted-foreground">The table you pick here also supplies the rules it calls to Try and Tests.</p>
      </form>
      <ExplainSheet request={request} open={open} onOpenChange={setOpen} />
    </section>
  );
}
