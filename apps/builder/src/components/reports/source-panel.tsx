"use client";

import { Input } from "@wb/ui/components/input";
import type { ReportDefinition } from "@/lib/reports-dto";
import { setSource, type TableMeta } from "./definition-model";
import { Panel, Problems, selectClass } from "./panel";

/** 1. Source: a table, or "Time in state" (a table, its status column and a window in days, 1 to 400). */
export function SourcePanel({ def, metas, problems, onChange }: { def: ReportDefinition; metas: TableMeta[]; problems: string[]; onChange: (d: ReportDefinition) => void }) {
  const source = def.source;
  const table = metas.find((t) => t.key === source.table);
  const statusColumns = (table?.columns ?? []).filter((c) => c.type === "status");
  // A new source starts a new report body: the joins and everything that reads them would no longer mean the same thing.
  const reset = (s: ReportDefinition["source"]) => ({ ...setSource(def, s), joins: [], filters: [], dimensions: [], measures: [{ key: "rows", label: "Rows", fn: "count" as const }] });
  return (
    <Panel title="1. Source" hint="The rows the report counts: a table, or the time each row spent in each state." testId="report-source">
      <div className="flex flex-wrap items-center gap-3">
        <select aria-label="Source kind" className={selectClass} value={source.kind} data-testid="source-kind"
          onChange={(e) => onChange(reset(e.target.value === "table" ? { kind: "table", table: source.table } : { kind: "state_time", table: source.table, statusColumn: statusColumns[0]?.key ?? "", windowDays: 35 }))}>
          <option value="table">Table</option>
          <option value="state_time">Time in state</option>
        </select>
        <select aria-label="Source table" className={selectClass} value={source.table} data-testid="source-table"
          onChange={(e) => onChange(reset(source.kind === "table" ? { kind: "table", table: e.target.value } : { kind: "state_time", table: e.target.value, statusColumn: "", windowDays: source.windowDays }))}>
          {metas.map((t) => (
            <option key={t.id} value={t.key}>{t.name}</option>
          ))}
        </select>
        {source.kind === "state_time" && (
          <>
            <select aria-label="Status column" className={selectClass} value={source.statusColumn} data-testid="source-status"
              onChange={(e) => onChange({ ...def, source: { ...source, statusColumn: e.target.value } })}>
              <option value="">Status column…</option>
              {statusColumns.map((c) => (
                <option key={c.key} value={c.key}>{c.label}</option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-sm">
              Last
              <Input type="number" min={1} max={400} className="h-8 w-20" aria-label="Window in days" data-testid="source-window" value={source.windowDays}
                onChange={(e) => onChange({ ...def, source: { ...source, windowDays: Math.min(400, Math.max(1, Math.floor(Number(e.target.value)) || 1)) } })} />
              days
            </label>
          </>
        )}
      </div>
      <Problems messages={problems} />
    </Panel>
  );
}
