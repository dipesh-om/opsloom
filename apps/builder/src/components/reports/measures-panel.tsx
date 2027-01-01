"use client";

import * as React from "react";
import { XIcon } from "lucide-react";
import { FilterBuilder } from "@wb/core/table-grid";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import type { FilterItem, ReportDefinition, ReportMeasure, ReportProblem } from "@/lib/reports-dto";
import { addMeasure, MAX_MEASURES, measureFns, percentOperands, problemsAt, refOptions, uniqueKey, type MeasureFn, type RefOption, type TableMeta } from "./definition-model";
import { filterColumns } from "./filter-columns";
import { Panel, Problems, selectClass } from "./panel";
import { RefSelect } from "./dimensions-panel";
import { Checkbox } from "@wb/ui/components/checkbox";

const FN_LABELS: Record<MeasureFn | "percent", string> = { count: "Count", sum: "Sum", avg: "Average", min: "Smallest", max: "Largest", distinct: "Distinct count", percent: "Percent" };

/** A short sentence for a measure in the list, e.g. `Sum of Seconds in state ÷ 3600, only where State is on_road`. */
function describeMeasure(m: ReportMeasure, refLabel: (ref: string) => string): string {
  if (m.fn === "percent") {
    if ("numerator" in m) return `${m.numerator} as a percent of ${m.denominator}`;
    return `Share of rows where ${m.where.length} condition${m.where.length === 1 ? "" : "s"} hold`;
  }
  const what = "ref" in m && m.ref ? ` of ${refLabel(m.ref)}` : m.fn === "count" ? " of rows" : "";
  const div = "divideBy" in m && m.divideBy ? ` ÷ ${m.divideBy}` : "";
  const where = m.where?.length ? `, only where ${m.where.length} condition${m.where.length === 1 ? "" : "s"} hold` : "";
  return `${FN_LABELS[m.fn]}${what}${div}${where}`;
}

type Draft = { fn: MeasureFn | "percent_ratio" | "percent_share"; ref: string; label: string; hours: boolean; where: FilterItem[]; numerator: string; denominator: string };
const EMPTY: Draft = { fn: "count", ref: "", label: "", hours: false, where: [], numerator: "", denominator: "" };

/** Build the measure a draft describes, or null while it is incomplete. */
function measureOfDraft(d: Draft, key: string, type: string | null): ReportMeasure | null {
  const label = d.label.trim();
  if (!label) return null;
  if (d.fn === "percent_ratio") return d.numerator && d.denominator && d.numerator !== d.denominator ? { key, label, fn: "percent", numerator: d.numerator, denominator: d.denominator } : null;
  if (d.fn === "percent_share") return d.where.length ? { key, label, fn: "percent", where: d.where } : null;
  const where = d.where.length ? { where: d.where } : {};
  if (d.fn === "count") return { key, label, fn: "count", ...(d.ref ? { ref: d.ref } : {}), ...where };
  if (!d.ref || !measureFns(type).includes(d.fn)) return null;
  if (d.fn === "distinct") return { key, label, fn: "distinct", ref: d.ref, ...where };
  return { key, label, fn: d.fn, ref: d.ref, ...(d.hours ? { divideBy: 3600 } : {}), ...where };
}

/** 5. Measures: a function, a column, an optional "only where…" filter, divide by (hours) and a label; percent picks two earlier measures. */
export function MeasuresPanel({ def, metas, problems, onChange }: { def: ReportDefinition; metas: TableMeta[]; problems: ReportProblem[]; onChange: (d: ReportDefinition) => void }) {
  const options = refOptions(def, metas);
  const typeOf = (ref: string) => options.find((o) => o.ref === ref)?.type ?? null;
  const [draft, setDraft] = React.useState<Draft>(EMPTY);
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const ratioOperands = percentOperands(def, def.measures.length);
  const fnChoices = draft.ref ? measureFns(typeOf(draft.ref)) : (["count"] as MeasureFn[]);
  const built = measureOfDraft(draft, uniqueKey(draft.label || "measure", [...def.dimensions.map((d) => d.key), ...def.measures.map((m) => m.key)]), typeOf(draft.ref));
  const showRef = draft.fn !== "percent_ratio" && draft.fn !== "percent_share";
  const refLabel = (ref: string) => options.find((o: RefOption) => o.ref === ref)?.label ?? ref;
  const columns = filterColumns(def, metas);

  return (
    <Panel title="5. Measures" hint={`What the report calculates for each group (1 to ${MAX_MEASURES}).`} testId="report-measures">
      <ul className="space-y-2">
        {def.measures.map((m, i) => (
          <li key={m.key} className="space-y-1" data-testid="measure-row">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">{m.label}</span>
              <code className="text-xs text-muted-foreground">{m.key}</code>
              <span className="text-xs text-muted-foreground">{describeMeasure(m, refLabel)}</span>
              <Button type="button" variant="ghost" size="icon" className="size-6" aria-label={`Remove measure ${m.label}`} disabled={def.measures.length <= 1} title={def.measures.length <= 1 ? "A report needs at least one measure" : undefined}
                onClick={() => onChange({ ...def, measures: def.measures.filter((x, j) => j !== i && !("numerator" in x && (x.numerator === m.key || x.denominator === m.key))) })}>
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <Problems messages={problemsAt(problems, `measures[${i}]`)} />
          </li>
        ))}
      </ul>
      {def.measures.length < MAX_MEASURES && (
        <div className="space-y-2 rounded-md border border-dashed p-3" data-testid="measure-draft">
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label="Measure function" data-testid="measure-fn" className={selectClass} value={draft.fn}
              onChange={(e) => set({ fn: e.target.value as Draft["fn"], numerator: "", denominator: "" })}>
              {fnChoices.map((f) => (
                <option key={f} value={f}>{FN_LABELS[f]}</option>
              ))}
              <option value="percent_ratio">Percent of two measures</option>
              <option value="percent_share">Share of rows where…</option>
            </select>
            {showRef && (
              <RefSelect options={options} value={draft.ref} label="Measure column" testId="measure-ref" placeholder={draft.fn === "count" ? "Rows (no column)" : "Choose a column…"}
                onChange={(ref) => set({ ref, fn: measureFns(typeOf(ref)).includes(draft.fn as MeasureFn) ? draft.fn : "count" })} />
            )}
            {draft.fn === "percent_ratio" && (
              <>
                <select aria-label="Numerator" data-testid="measure-numerator" className={selectClass} value={draft.numerator} onChange={(e) => set({ numerator: e.target.value, denominator: draft.denominator === e.target.value ? "" : draft.denominator })}>
                  <option value="">Numerator…</option>
                  {ratioOperands.map((k) => (
                    <option key={k} value={k}>{k}</option>
                  ))}
                </select>
                <span className="text-sm">÷</span>
                <select aria-label="Denominator" data-testid="measure-denominator" className={selectClass} value={draft.denominator} onChange={(e) => set({ denominator: e.target.value })}>
                  <option value="">Denominator…</option>
                  {ratioOperands.filter((k) => k !== draft.numerator).map((k) => (
                    <option key={k} value={k}>{k}</option>
                  ))}
                </select>
              </>
            )}
            {(draft.fn === "sum" || draft.fn === "avg" || draft.fn === "min" || draft.fn === "max") && ["number", "currency", "seconds", "auto_number"].includes(typeOf(draft.ref) ?? "") && (
              <label className="flex items-center gap-1.5 text-sm">
                <Checkbox checked={draft.hours} onCheckedChange={(v) => set({ hours: v === true })} data-testid="measure-hours" />
                Divide by 3600 (seconds to hours)
              </label>
            )}
            <Input aria-label="Measure label" data-testid="measure-label" className="h-8 w-44" placeholder="Label" value={draft.label} onChange={(e) => set({ label: e.target.value })} />
            {draft.fn !== "percent_ratio" && (
              <FilterBuilder tableId={metas.find((t) => t.key === def.source.table)?.id ?? ""} columns={columns} filters={draft.where} onChange={(where) => set({ where })} />
            )}
            <Button type="button" size="sm" disabled={!built} data-testid="measure-add" onClick={() => { if (built) { onChange(addMeasure(def, built)); setDraft(EMPTY); } }}>
              Add measure
            </Button>
          </div>
          {draft.fn === "percent_ratio" && ratioOperands.length < 2 && <p className="text-xs text-muted-foreground">A percent of two measures needs two earlier Count or Sum measures.</p>}
        </div>
      )}
      <Problems messages={problems.filter((p) => p.path === "measures").map((p) => p.message)} />
    </Panel>
  );
}
