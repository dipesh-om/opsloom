"use client";

import { ShieldIcon, XIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Toggle } from "@wb/ui/components/toggle";
import type { ReportBucket, ReportDefinition, ReportProblem } from "@/lib/reports-dto";
import { addDimension, canToggleScope, MAX_DIMENSIONS, problemsAt, refOptions, removeDimension, setBucket, setScope, type RefOption, type TableMeta } from "./definition-model";
import { Panel, Problems, selectClass } from "./panel";

const BUCKETS: { value: ReportBucket | ""; label: string }[] = [
  { value: "", label: "None" },
  { value: "day", label: "Day (IST)" },
  { value: "week", label: "Week (IST)" },
  { value: "month", label: "Month (IST)" },
  { value: "quarter", label: "Quarter (IST)" },
  { value: "year", label: "Year (IST)" },
];

/** Options grouped by the table they come from, as `<optgroup>`s. */
export function RefSelect({ options, value, onChange, label, testId, placeholder }: { options: RefOption[]; value: string; onChange: (ref: string) => void; label: string; testId?: string; placeholder?: string }) {
  const groups = [...new Set(options.map((o) => o.group))];
  return (
    <select aria-label={label} data-testid={testId} className={`${selectClass} min-w-0`} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder ?? "Choose a column…"}</option>
      {groups.map((g) => (
        <optgroup key={g} label={g}>
          {options.filter((o) => o.group === g).map((o) => (
            <option key={o.ref} value={o.ref}>{o.label}</option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** 4. Dimensions: pick a column; a date or datetime also takes None, Day, Week or Month (IST). The shield marks a scope dimension. */
export function DimensionsPanel({ def, metas, problems, onChange }: { def: ReportDefinition; metas: TableMeta[]; problems: ReportProblem[]; onChange: (d: ReportDefinition) => void }) {
  const options = refOptions(def, metas);
  const replace = (i: number, dim: ReportDefinition["dimensions"][number]) => onChange({ ...def, dimensions: def.dimensions.map((d, j) => (j === i ? dim : d)) });
  return (
    <Panel title="4. Dimensions" hint={`What the report groups by (up to ${MAX_DIMENSIONS}). The shield marks a column that row access is checked against.`} testId="report-dimensions">
      <ul className="space-y-2">
        {def.dimensions.map((d, i) => {
          const opt = options.find((o) => o.ref === d.ref);
          const messages = problemsAt(problems, `dimensions[${i}]`);
          return (
            <li key={d.key} className="space-y-1" data-testid="dimension-row">
              <div className="flex flex-wrap items-center gap-2">
                <Input aria-label={`Dimension ${i + 1} label`} className="h-8 w-44" value={d.label} onChange={(e) => replace(i, { ...d, label: e.target.value })} />
                <code className="text-xs text-muted-foreground">{d.ref}</code>
                {opt?.bucketable && (
                  <select aria-label={`Dimension ${i + 1} bucket`} data-testid="dimension-bucket" className={selectClass} value={d.bucket ?? ""} onChange={(e) => replace(i, setBucket(d, (e.target.value || undefined) as ReportBucket | undefined))}>
                    {BUCKETS.map((b) => (
                      <option key={b.value} value={b.value}>{b.label}</option>
                    ))}
                  </select>
                )}
                <Toggle
                  size="sm"
                  variant="outline"
                  aria-label={`Dimension ${i + 1} is a scope dimension`}
                  data-testid="dimension-scope"
                  pressed={!!d.scope}
                  disabled={!canToggleScope(d)}
                  title={canToggleScope(d) ? "Scope dimension: row access is checked against this column" : "A bucketed column cannot be a scope dimension"}
                  onPressedChange={(on) => replace(i, setScope(d, on))}
                >
                  <ShieldIcon />
                </Toggle>
                <Button type="button" variant="ghost" size="icon" className="size-6" aria-label={`Remove dimension ${d.label}`} onClick={() => onChange(removeDimension(def, i))}>
                  <XIcon className="size-3.5" />
                </Button>
              </div>
              <Problems messages={messages} />
            </li>
          );
        })}
      </ul>
      <RefSelect
        options={options.filter((o) => o.dimensionable)}
        value=""
        label="Add dimension"
        testId="dimension-add"
        placeholder={def.dimensions.length >= MAX_DIMENSIONS ? `At most ${MAX_DIMENSIONS} dimensions` : "Add dimension…"}
        onChange={(ref) => {
          const o = options.find((x) => x.ref === ref);
          if (o && def.dimensions.length < MAX_DIMENSIONS) onChange(addDimension(def, metas, ref, o.label));
        }}
      />
      <Problems messages={problems.filter((p) => p.path === "dimensions").map((p) => p.message)} />
    </Panel>
  );
}
