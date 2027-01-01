// Report page URL codec (spec 2026-10-03-analytics-reporting-design.md §10.2): `f` filters and `s` sort use the table
// codec of @wb/types; `g` (group-by, report pages only) is a comma list of dimension keys. `q` and `v` are not used.
// Pure: no React, no I/O.
import { decodeFilters, decodeSorts, encodeFilters, encodeSorts } from "@wb/types";
import type { FilterItem, SortSpec } from "@wb/types";

export interface ReportViewState {
  filters: FilterItem[];
  /** 0-3 sort keys (dimension or measure keys). */
  sorts: SortSpec[];
  /** null = the URL did not say (use the definition's `display.groupBy`); [] = no grouping. */
  groupBy: string[] | null;
}

export type ReportUrlWarning = "bad_filters" | "bad_sort";

const URL_KEYS = ["f", "s", "g"] as const;
const DIMENSION_KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;

export function parseGroupBy(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(",")) if (DIMENSION_KEY_RE.test(part) && !out.includes(part)) out.push(part);
  return out;
}

/** null when none of f, s, g is present. Malformed parts are dropped with a warning, never thrown. */
export function parseReportSearchParams(sp: URLSearchParams): { state: ReportViewState; warnings: ReportUrlWarning[] } | null {
  if (!URL_KEYS.some((k) => sp.has(k))) return null;
  const warnings: ReportUrlWarning[] = [];
  let filters: FilterItem[] = [];
  const f = sp.get("f");
  if (f) {
    try {
      filters = decodeFilters(f);
    } catch {
      warnings.push("bad_filters");
    }
  }
  let sorts: SortSpec[] = [];
  const s = sp.get("s");
  if (s) {
    try {
      sorts = decodeSorts(s);
    } catch {
      warnings.push("bad_sort");
    }
  }
  const g = sp.get("g");
  return { state: { filters, sorts, groupBy: g === null ? null : parseGroupBy(g) }, warnings };
}

/** The search params of a state; empty parts are left out (`groupBy: []` is written as `g=`). */
export function toReportSearchParams(state: ReportViewState): URLSearchParams {
  const sp = new URLSearchParams();
  if (state.filters.length) sp.set("f", encodeFilters(state.filters));
  if (state.sorts.length) sp.set("s", encodeSorts(state.sorts));
  if (state.groupBy !== null) sp.set("g", state.groupBy.join(","));
  return sp;
}

/**
 * The state without the sorts whose key is not in `sortKeys` (the group-by dimensions and measures of the result) and the
 * filter clauses whose key is not in `filterKeys` (every dimension and measure: filters apply before the group by). A group left with one clause becomes that clause; an empty one is dropped. Returns `state` itself when
 * nothing was dropped.
 */
export function pruneViewState(state: ReportViewState, keys: { sortKeys: ReadonlySet<string>; filterKeys: ReadonlySet<string> }): ReportViewState {
  const sorts = state.sorts.filter((s) => keys.sortKeys.has(s.column));
  const available = keys.filterKeys;
  const filters: FilterItem[] = [];
  for (const item of state.filters) {
    if (!("any" in item)) {
      if (available.has(item.column)) filters.push(item);
      continue;
    }
    const kept = item.any.filter((c) => available.has(c.column));
    if (kept.length === item.any.length) filters.push(item);
    else if (kept.length === 1) filters.push(kept[0]!);
    else if (kept.length > 1) filters.push({ any: kept });
  }
  const same = sorts.length === state.sorts.length && filters.length === state.filters.length && filters.every((x, i) => x === state.filters[i]);
  return same ? state : { ...state, filters, sorts };
}
