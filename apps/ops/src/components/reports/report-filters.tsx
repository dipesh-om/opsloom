"use client";

import * as React from "react";
import { FilterIcon, PlusIcon, XIcon } from "lucide-react";
import { isFilterGroup } from "@wb/types";
import type { ColumnDTO, ColumnType, FilterClause, FilterItem, FilterOp } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { useReportFacets } from "@wb/core/reports/use-report";
import { clauseLabel, FilterValueEditor, isCompleteValue, normalizeClause, type FacetsView } from "@wb/core/table-grid";

/** What the filter bar needs of a dimension: its key, label and a column type (date for a bucket, else text/number). */
export interface DimensionInfo {
  key: string;
  label: string;
  type: ColumnType;
}

const DATE_TYPES: readonly ColumnType[] = ["date", "datetime"];
const isDate = (d: DimensionInfo) => DATE_TYPES.includes(d.type);
const MAX_GROUP = 20;
const select = "h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm";

/** Facet checklist data for one dimension (`GET /v1/reports/:id/facets/:dimension`), the search box debounced. */
function useDimensionFacets(reportId: string, dimension: string, filters: FilterItem[], enabled: boolean, labels: Map<string, string>): FacetsView {
  const [within, setWithin] = React.useState("");
  const [term, setTerm] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setTerm(within.trim()), 300);
    return () => clearTimeout(t);
  }, [within]);
  const q = useReportFacets(reportId, dimension, filters, { within: term, enabled });
  for (const v of q.data?.values ?? []) if (typeof v.value === "string") labels.set(`${dimension}:${v.value}`, v.label);
  return {
    values: q.data?.values ?? [],
    partial: q.data?.partial ?? false,
    loading: enabled && (q.isPending || (q.isPlaceholderData && q.isFetching)),
    error: q.isError && !q.data,
    within,
    onWithin: setWithin,
    allowEmpty: true,
    labelOf: (v) => labels.get(`${dimension}:${String(v)}`),
  };
}

const asColumn = (d: DimensionInfo) => ({ key: d.key, label: d.label, type: d.type }) as unknown as ColumnDTO;

interface Draft {
  dimension: string;
  op: FilterOp;
  value: unknown;
  /** Index of the filter item this clause is ORed with, or null for a new AND item. */
  orWith: number | null;
}

function AddFilter({ reportId, dimensions, filters, labels, onAdd }: { reportId: string; dimensions: DimensionInfo[]; filters: FilterItem[]; labels: Map<string, string>; onAdd(next: FilterItem[]): void }) {
  const [open, setOpen] = React.useState(false);
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const dim = dimensions.find((d) => d.key === draft?.dimension);
  const list = !!dim && !isDate(dim);
  const facets = useDimensionFacets(reportId, draft?.dimension ?? "", filters, open && list, labels);

  const start = (key: string) => {
    const d = dimensions.find((x) => x.key === key);
    setDraft(d ? { dimension: key, op: isDate(d) ? "eq" : "in", value: isDate(d) ? null : [], orWith: null } : null);
  };
  const close = () => {
    setOpen(false);
    setDraft(null);
  };
  const complete = !!dim && !!draft && isCompleteValue(asColumn(dim), draft.op, draft.value);
  const apply = () => {
    if (!dim || !draft || !complete) return;
    const clause = normalizeClause(asColumn(dim), { column: dim.key, op: draft.op, value: draft.value });
    const at = draft.orWith;
    let next: FilterItem[];
    if (at !== null && filters[at]) {
      const target = filters[at]!;
      const any: FilterClause[] = isFilterGroup(target) ? [...target.any, clause] : [target, clause];
      next = filters.map((f, i) => (i === at ? { any: any.slice(0, MAX_GROUP) } : f));
    } else next = [...filters, clause];
    onAdd(next);
    close();
  };
  return (
    <Popover open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="xs" data-testid="add-report-filter">
          <PlusIcon /> Add filter
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3">
        <select aria-label="Dimension" className={select} value={draft?.dimension ?? ""} onChange={(e) => start(e.target.value)}>
          <option value="">Choose a dimension…</option>
          {dimensions.map((d) => (
            <option key={d.key} value={d.key}>
              {d.label}
            </option>
          ))}
        </select>
        {dim && draft && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              apply();
            }}
          >
            {list ? (
              <div role="radiogroup" aria-label="Include or exclude" className="flex gap-1">
                {(
                  [
                    ["in", "Include"],
                    ["not_in", "Exclude"],
                  ] as const
                ).map(([op, label]) => (
                  <button
                    key={op}
                    type="button"
                    role="radio"
                    aria-checked={draft.op === op}
                    onClick={() => setDraft({ ...draft, op })}
                    className={`h-7 flex-1 rounded-md border px-2 text-xs ${draft.op === op ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted"}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : (
              <select aria-label="Operator" className={select} value={draft.op} onChange={(e) => setDraft({ ...draft, op: e.target.value as FilterOp, value: e.target.value === "between" ? [null, null] : null })}>
                <option value="eq">Is</option>
                <option value="between">Is between</option>
              </select>
            )}
            <FilterValueEditor column={asColumn(dim)} op={draft.op} value={draft.value} onChange={(value) => setDraft({ ...draft, value })} facets={list ? facets : undefined} />
            {filters.length > 0 && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                Match any with
                <select aria-label="Or with" className="h-7 flex-1 rounded-md border border-input bg-transparent px-1 text-xs" value={draft.orWith ?? ""} onChange={(e) => setDraft({ ...draft, orWith: e.target.value === "" ? null : Number(e.target.value) })}>
                  <option value="">(add as a separate filter)</option>
                  {filters.map((f, i) => (
                    <option key={i} value={i}>
                      {itemLabel(f, dimensions, labels)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Button type="submit" size="sm" disabled={!complete}>
              Apply
            </Button>
          </form>
        )}
      </PopoverContent>
    </Popover>
  );
}

function clauseText(c: FilterClause, dimensions: DimensionInfo[], labels: Map<string, string>): string {
  const d = dimensions.find((x) => x.key === c.column) ?? { key: c.column, label: c.column, type: "text" as ColumnType };
  return clauseLabel(asColumn(d), c, (v) => labels.get(`${c.column}:${String(v)}`) ?? String(v));
}

function itemLabel(item: FilterItem, dimensions: DimensionInfo[], labels: Map<string, string>): string {
  return isFilterGroup(item) ? item.any.map((c) => clauseText(c, dimensions, labels)).join(" or ") : clauseText(item, dimensions, labels);
}

export interface ReportFiltersProps {
  reportId: string;
  dimensions: DimensionInfo[];
  filters: FilterItem[];
  /** Labels seen for facet values (ids of links and members), shared with the page so chips keep their names. */
  labels: Map<string, string>;
  onChange(next: FilterItem[]): void;
}

/**
 * The filter bar: one chip per clause or OR-group, "Add filter" (a dimension, then a facet checklist or a relative
 * date), and "Clear all". Every change is a new filter list handed to `onChange` (the page puts it in the URL `f`).
 */
export function ReportFilters({ reportId, dimensions, filters, labels, onChange }: ReportFiltersProps) {
  return (
    <div data-filter-bar className="flex flex-wrap items-center gap-1.5">
      <FilterIcon className="size-3.5 text-muted-foreground" aria-hidden />
      <div role="list" aria-label="Active filters" className="flex flex-wrap items-center gap-1.5">
        {filters.map((item, i) => (
          <span key={`${i}:${itemLabel(item, dimensions, labels)}`} role="listitem" data-testid="filter-chip" className="inline-flex items-center gap-1 rounded-full border bg-muted/50 py-0 pl-2.5 pr-0.5 text-xs">
            {itemLabel(item, dimensions, labels)}
            <button type="button" aria-label={`Remove filter ${itemLabel(item, dimensions, labels)}`} className="inline-flex size-6 items-center justify-center rounded-full hover:bg-accent -my-0.5 max-sm:-my-3 max-sm:size-11" onClick={() => onChange(filters.filter((_, j) => j !== i))}>
              <XIcon className="size-3" />
            </button>
          </span>
        ))}
      </div>
      <AddFilter reportId={reportId} dimensions={dimensions} filters={filters} labels={labels} onAdd={onChange} />
      {filters.length > 0 && (
        <Button type="button" variant="ghost" size="xs" onClick={() => onChange([])}>
          Clear all
        </Button>
      )}
    </div>
  );
}
