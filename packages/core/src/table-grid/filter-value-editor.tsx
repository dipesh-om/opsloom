"use client";

import * as React from "react";
import { CheckIcon } from "lucide-react";
import { LIMITS, RELATIVE_OPS, type ColumnDTO, type ColumnType, type FacetValue, type FilterOp, type RelativeDate } from "@wb/types";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";
import { ARRAY_OPS, NO_VALUE_OPS, facetRowKey, isCompleteValue, isDatetimeType } from "./clauses";

export { ARRAY_OPS, NO_VALUE_OPS, isCompleteValue };

/** The facet list a value editor shows for `in`-style ops (search box, counts, "(Empty)"). */
export interface FacetsView {
  values: readonly FacetValue[];
  /** The server gave up (timeout): only a search term narrows the list. */
  partial: boolean;
  loading: boolean;
  error?: boolean;
  /** The search box text and its setter; the caller debounces it into the request. */
  within: string;
  onWithin(text: string): void;
  /** Values that may be picked as "(Empty)" (a multi-select cannot filter on it). */
  allowEmpty?: boolean;
  /** Labels seen for values that dropped out of the list (a cascading facet omits values with no rows left). */
  labelOf?(value: unknown): string | undefined;
}

/** The server returns at most this many facet values; a full list means there may be more. */
const FACET_LIMIT = LIMITS.facetDefault;

const DATE_TYPES: ReadonlySet<ColumnType> = new Set(["date", "datetime", "created_at", "updated_at"]);
const NUMBER_TYPES: ReadonlySet<ColumnType> = new Set(["number", "currency", "auto_number"]);

export const RELATIVE_PRESETS: readonly { value: RelativeDate; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "last_7_days", label: "Last 7 days" },
  { value: "last_30_days", label: "Last 30 days" },
  { value: "this_week", label: "This week" },
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "this_year", label: "This year" },
];

export function isRelativeValue(v: unknown): v is { relative: RelativeDate } {
  return !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as { relative?: unknown }).relative === "string";
}

const pad = (n: number) => String(n).padStart(2, "0");
/** ISO instant → the value of a `datetime-local` input, in the browser's zone. */
function toLocalInput(iso: unknown): string {
  if (typeof iso !== "string" || iso === "") return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(text: string): string | null {
  if (!text) return null;
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** One scalar input by column type: number, date (plain `YYYY-MM-DD`), datetime (local → ISO) or text. */
function ScalarInput({ column, value, onChange, label, dayOnly }: { column: Pick<ColumnDTO, "type">; value: unknown; onChange(v: unknown): void; label: string; dayOnly?: boolean }) {
  if (NUMBER_TYPES.has(column.type)) {
    return (
      <Input
        type="number"
        aria-label={label}
        value={typeof value === "number" ? String(value) : ""}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
      />
    );
  }
  if (column.type === "date" || dayOnly) {
    return <Input type="date" aria-label={label} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value || null)} />;
  }
  if (DATE_TYPES.has(column.type)) {
    return <Input type="datetime-local" aria-label={label} value={toLocalInput(value)} onChange={(e) => onChange(fromLocalInput(e.target.value))} />;
  }
  return <Input aria-label={label} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)} />;
}

/** The checklist of facet values with counts, a search box, "(Empty)" and the too-many-values notice. */
function FacetChecklist({ selected, onChange, facets }: { selected: readonly unknown[]; onChange(next: unknown[]): void; facets: FacetsView }) {
  const shown = facets.allowEmpty === false ? facets.values.filter((v) => v.value !== null) : facets.values;
  const listed = new Set(shown.map((v) => v.value));
  // a selection that dropped out of the (cascaded or searched) list stays visible so it can be unchecked
  const extra = selected.filter((v) => !listed.has(v as FacetValue["value"]));
  const toggle = (v: unknown) => onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);
  const row = (value: unknown, label: string, count?: number) => {
    const on = selected.includes(value);
    return (
      <button
        key={facetRowKey(value)}
        type="button"
        role="checkbox"
        aria-checked={on}
        onClick={() => toggle(value)}
        className="flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
      >
        <span className={cn("flex size-4 shrink-0 items-center justify-center rounded-sm border", on && "border-primary bg-primary text-primary-foreground")}>{on && <CheckIcon className="size-3" />}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count !== undefined && <span className="text-xs tabular-nums text-muted-foreground">{count}</span>}
      </button>
    );
  };
  return (
    <div className="space-y-2">
      <Input type="search" aria-label="Search values" placeholder="Search values" value={facets.within} onChange={(e) => facets.onWithin(e.target.value)} onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} />
      {facets.partial && (
        <p className="text-xs text-muted-foreground">{facets.within.trim() ? "Still too many values — keep typing to narrow the list" : "Too many values — type to search"}</p>
      )}
      {!facets.partial && facets.values.length >= FACET_LIMIT && (
        <p className="text-xs text-muted-foreground">Showing the first {FACET_LIMIT} values — type to search for others</p>
      )}
      {facets.error && <p role="alert" className="text-xs text-destructive">Could not load the values</p>}
      <div className="max-h-56 space-y-0.5 overflow-y-auto" data-facet-list>
        {extra.map((v) => row(v, v === null ? "(Empty)" : (facets.labelOf?.(v) ?? String(v))))}
        {shown.map((v) => row(v.value, v.label || (v.value === null ? "(Empty)" : String(v.value)), v.count))}
        {!facets.loading && !facets.partial && !facets.error && shown.length === 0 && extra.length === 0 && <p className="px-1.5 py-1 text-xs text-muted-foreground">No values</p>}
        {facets.loading && shown.length === 0 && <p className="px-1.5 py-1 text-xs text-muted-foreground">Loading…</p>}
      </div>
    </div>
  );
}

export interface FilterValueEditorProps {
  column: Pick<ColumnDTO, "type" | "label">;
  op: FilterOp;
  value: unknown;
  onChange(value: unknown): void;
  /** The facet list, required for the list ops (`in`, `not_in`, `has_*`); without it they render nothing. */
  facets?: FacetsView;
}

/**
 * The value of one filter clause for its op: nothing for the emptiness and checkbox ops, a checklist of facet values
 * for `in`/`not_in`/`has_*`, two inputs for `between`, a relative-date preset for date columns and one input otherwise.
 * Shared by the header popover, the chips and the builder.
 */
export function FilterValueEditor({ column, op, value, onChange, facets }: FilterValueEditorProps) {
  if (NO_VALUE_OPS.has(op)) return null;
  if (ARRAY_OPS.has(op)) {
    const selected = Array.isArray(value) ? (value as unknown[]) : [];
    // A list op always has its facets: member and link values are ids that a typed text could never name.
    return facets ? <FacetChecklist selected={selected} onChange={onChange} facets={facets} /> : null;
  }
  const dates = DATE_TYPES.has(column.type) && RELATIVE_OPS.has(op);
  const relative = isRelativeValue(value) ? value.relative : "";
  const dayOnly = isDatetimeType(column.type) && op === "eq"; // "is on <day>": sent as the whole day
  const reversed = op === "between" && Array.isArray(value) && value[0] !== null && value[1] !== null && value[0] !== "" && value[1] !== "" && value[0] > value[1];
  return (
    <div className="space-y-2">
      {dates && (
        <select
          aria-label="Relative date"
          className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm"
          value={relative}
          onChange={(e) => onChange(e.target.value ? { relative: e.target.value as RelativeDate } : op === "between" ? [null, null] : null)}
        >
          <option value="">Choose a date…</option>
          {RELATIVE_PRESETS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
      )}
      {reversed && <p role="alert" className="text-xs text-destructive">The first value must not be after the second</p>}
      {relative ? null : op === "between" ? (
        <div className="flex items-center gap-2">
          <ScalarInput column={column} label={`${column.label} from`} value={Array.isArray(value) ? value[0] : null} onChange={(v) => onChange([v, Array.isArray(value) ? value[1] : null])} />
          <span className="text-xs text-muted-foreground">and</span>
          <ScalarInput column={column} label={`${column.label} to`} value={Array.isArray(value) ? value[1] : null} onChange={(v) => onChange([Array.isArray(value) ? value[0] : null, v])} />
        </div>
      ) : (
        <ScalarInput column={column} label={`${column.label} value`} value={value} onChange={onChange} dayOnly={dayOnly} />
      )}
    </div>
  );
}
