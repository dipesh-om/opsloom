"use client";

// Impact: a dry run of the draft over a table column's rows, or over pasted samples. Writes nothing.
// It runs on the last saved draft (the server's), so the page enables it only once the draft is saved.
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { ModuleDTO, RuleImpactDTO, RuleImpactRequest, TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useImpact } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { calcPickerMode, MANUAL_COLUMN_HINT } from "./compare-model.ts";
import { calcColumnsOf, errorMessage, parseSamples } from "./rule-text.ts";
import { showValue } from "@wb/core/rules/explain-model";
import { sectionTitleClass } from "@wb/ui/lib/typography";

export function ImpactPanel({ ruleId, ruleKey, draftGen, enabled, onResult }: { ruleId: string; ruleKey: string; /** Changes with every edit: a result belongs to the draft it ran on. */ draftGen: number; enabled: boolean; onResult?: (r: RuleImpactDTO | null, gen?: number) => void }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const [mode, setMode] = React.useState<"table" | "samples">("table");
  const [tableId, setTableId] = React.useState("");
  const [columnKey, setColumnKey] = React.useState("");
  const [samples, setSamples] = React.useState("");
  const [asOf, setAsOf] = React.useState("");
  const [formError, setFormError] = React.useState<string | null>(null);
  const [shown, setShown] = React.useState<{ gen: number; r: RuleImpactDTO } | null>(null);
  const result = shown && shown.gen === draftGen ? shown.r : null;
  const [error, setError] = React.useState<string | null>(null);
  const impact = useImpact(ruleId);

  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`), enabled: mode === "table", retry: false });
  const tables = (Array.isArray(modules.data) ? modules.data : []).flatMap((m) => (Array.isArray(m?.tables) ? m.tables : []));
  const table = useQuery({ queryKey: qk.table(tableId), queryFn: () => platform.get<TableDTO>(`/v1/tables/${tableId}`), enabled: mode === "table" && !!tableId, retry: false });
  const allColumns = Array.isArray(table.data?.columns) ? table.data.columns : [];
  const columns = calcColumnsOf(allColumns, ruleKey);
  // The server sends no `calc` yet: when no column of the table is calculated at all, type the key instead.
  const anyCalc = allColumns.filter((c) => typeof (c as { calc?: { rule?: unknown } | null }).calc?.rule === "string").length;
  const manual = calcPickerMode(tableId, table.isSuccess, anyCalc) === "manual";

  async function run() {
    setFormError(null);
    setError(null);
    const gen = draftGen;
    let body: RuleImpactRequest;
    if (mode === "table") {
      if (!tableId) return setFormError("Pick a table.");
      body = columnKey ? { tableId, columnKey } : { tableId };
    } else {
      const p = parseSamples(samples);
      if ("error" in p) return setFormError(p.error);
      body = asOf ? { inputs: p.inputs, asOf } : { inputs: p.inputs };
    }
    try {
      const r = await impact.mutateAsync(body);
      setShown({ gen, r });
      onResult?.(r, gen);
    } catch (e) {
      setShown(null);
      onResult?.(null);
      setError(errorMessage(e));
    }
  }

  function switchMode(m: "table" | "samples") {
    setMode(m);
    setShown(null);
    setError(null);
    setFormError(null);
    onResult?.(null);
  }

  return (
    <section data-testid="rule-impact" aria-label="Impact" className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between">
        <h3 className={sectionTitleClass}>Impact</h3>
        <Button size="sm" variant="outline" data-testid="rule-impact-run" disabled={!enabled || impact.isPending} onClick={() => void run()}>
          {impact.isPending ? "Running..." : "Run impact"}
        </Button>
      </div>
      <div className="flex gap-3 text-xs" role="radiogroup" aria-label="Impact source">
        {(["table", "samples"] as const).map((m) => (
          <label key={m} className="flex items-center gap-1">
            <input type="radio" name="impact-mode" checked={mode === m} onChange={() => switchMode(m)} data-testid={`rule-impact-mode-${m}`} />
            {m === "table" ? "Table column" : "Pasted samples"}
          </label>
        ))}
      </div>
      {mode === "table" ? (
        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className="space-y-1">
            <Label htmlFor="impact-table" className="text-xs">Table</Label>
            <select id="impact-table" data-testid="rule-impact-table" className="h-8 w-full rounded-md border bg-background px-2 text-xs" value={tableId} onChange={(e) => { setTableId(e.target.value); setColumnKey(""); }}>
              <option value="">Choose...</option>
              {tables.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="impact-column" className="text-xs">Column</Label>
            {manual ? (
              <>
                <Input id="impact-column" data-testid="rule-impact-column" className="h-8 text-xs" value={columnKey} onChange={(e) => setColumnKey(e.target.value.trim())} placeholder="All rows (no column)" spellCheck={false} autoComplete="off" />
                <p data-testid="rule-impact-column-hint" className="text-muted-foreground">{MANUAL_COLUMN_HINT} (optional).</p>
              </>
            ) : (
              <select id="impact-column" data-testid="rule-impact-column" className="h-8 w-full rounded-md border bg-background px-2 text-xs" value={columnKey} disabled={!tableId} onChange={(e) => setColumnKey(e.target.value)}>
                <option value="">All rows (no column)</option>
                {columns.map((c) => (
                  <option key={c.id} value={c.key}>{c.label}</option>
                ))}
              </select>
            )}
            {!manual && tableId && table.data && columns.length === 0 ? <p data-testid="rule-impact-no-columns" className="text-muted-foreground">No column in this table is calculated by this rule; all rows will be used.</p> : null}
          </div>
          {modules.isError ? <p className="col-span-2 text-destructive">{describeError(modules.error).title}</p> : null}
        </div>
      ) : (
        <div className="space-y-1 text-xs">
          <Label htmlFor="impact-samples" className="text-xs">Samples (a JSON array, or one object per line)</Label>
          <textarea id="impact-samples" data-testid="rule-impact-samples" className="h-24 w-full rounded-md border bg-background p-2 font-mono text-xs" value={samples} onChange={(e) => setSamples(e.target.value)} spellCheck={false} />
          <Label htmlFor="impact-as-of" className="text-xs">As of (optional)</Label>
          <Input id="impact-as-of" type="date" className="h-8 text-xs" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </div>
      )}
      {formError ? <p role="alert" className="text-xs text-destructive">{formError}</p> : null}
      {error ? <p role="alert" data-testid="rule-impact-error" className="text-xs text-destructive">{error}</p> : null}
      {result ? <ImpactSummary r={result} /> : null}
    </section>
  );
}

function ImpactSummary({ r }: { r: RuleImpactDTO }) {
  const largest = Array.isArray(r.largest) ? r.largest : [];
  const errors = Array.isArray(r.errors) ? r.errors : [];
  const moves = Array.isArray(r.moves) ? r.moves : [];
  return (
    <div data-testid="rule-impact-summary" className="space-y-1 text-xs">
      <p>
        {r.rowsChanged} of {r.rowsEvaluated} rows change{r.sampled ? " (sampled)" : ""}
        {typeof r.totalChange === "number" ? ` · total change ${r.totalChange}` : ""}
      </p>
      {largest.length > 0 ? (
        <ul className="space-y-0.5">
          {largest.map((l, i) => (
            <li key={i} className="flex gap-2 font-mono">
              <span className="text-muted-foreground">{l.rowId ?? `#${l.index ?? i}`}</span>
              <span>{showValue(l.before)} to {showValue(l.after)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {moves.length > 0 ? (
        <ul className="space-y-0.5">
          {moves.map((m, i) => (
            <li key={i} className="font-mono">{showValue(m.from)} to {showValue(m.to)}: {m.count}</li>
          ))}
        </ul>
      ) : null}
      {errors.length > 0 ? (
        <ul className="space-y-0.5 text-destructive">
          {errors.map((e, i) => (
            <li key={i}>{e.rowId ?? (e.index !== null && e.index !== undefined ? `#${e.index}` : "row")}: {e.message}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
