// Table view state (02-interfaces.md §11.2): URL codec, initial-state precedence, access pruning, dirtiness.
// Pure: no React, no I/O. `groupBy` never travels through the URL (user state and saved views only).
import { decodeFilters, decodeSorts, encodeFilters, encodeSorts, isFilterGroup } from "@wb/types";
import type { ColumnDTO, FilterItem, MyAccessDTO, SortSpec, UserTableState, ViewDTO } from "@wb/types";

export interface TableViewState {
  /** Top-level clauses (joined by "and") and OR-groups, in the order they were authored. */
  filters: FilterItem[];
  /** 0-3 sort keys; the first is the primary key. */
  sorts: SortSpec[];
  search: string | null;
  viewId: string | null;
  groupBy: string | null;
}

export type UrlTableState = Omit<TableViewState, "groupBy">;

/** 'bad_filters' = `f` did not decode (filters dropped); 'bad_sort' = `s` did not decode (sort dropped). */
export type TableUrlWarning = "bad_filters" | "bad_sort";

export interface ParsedTableSearchParams {
  state: UrlTableState;
  warnings: TableUrlWarning[];
}

export type InitialStateSource = "url" | "user_state" | "default_view" | "empty";

const URL_KEYS = ["f", "s", "q", "v"] as const;

/** null when none of f, s, q, v is present. Malformed parts are dropped with a warning, never thrown. */
export function parseTableSearchParams(sp: URLSearchParams): ParsedTableSearchParams | null {
  if (!URL_KEYS.some((k) => sp.has(k))) return null;
  const warnings: TableUrlWarning[] = [];
  let filters: FilterItem[] = [];
  const f = sp.get("f");
  if (f !== null) {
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
  return {
    state: { filters, sorts, search: sp.get("q") || null, viewId: sp.get("v") || null },
    warnings,
  };
}

/** Writes f/s/q/v (empty parts omitted, stale ones removed); every other param of `keep` is kept. */
export function toTableSearchParams(state: TableViewState, keep?: URLSearchParams): URLSearchParams {
  const sp = new URLSearchParams(keep);
  for (const k of URL_KEYS) sp.delete(k);
  if (state.filters.length > 0) sp.set("f", encodeFilters(state.filters));
  if (state.sorts.length > 0) sp.set("s", encodeSorts(state.sorts));
  if (state.search) sp.set("q", state.search);
  if (state.viewId) sp.set("v", state.viewId);
  return sp;
}

/** The sorts of a stored state (`sorts`; a legacy record that only has `sort` is read as one key). */
function sortsOf(x: { sort: SortSpec | null; sorts?: SortSpec[] }): SortSpec[] {
  return x.sorts && x.sorts.length > 0 ? [...x.sorts] : x.sort ? [x.sort] : [];
}

const EMPTY: TableViewState = { filters: [], sorts: [], search: null, viewId: null, groupBy: null };

function fromView(v: ViewDTO): TableViewState {
  return stateOfSaved(v, v.id);
}

/** The view state a saved view (or the caller's saved user state) stands for. */
export function stateOfSaved(
  v: { filters: FilterItem[]; sort: SortSpec | null; sorts?: SortSpec[]; search: string | null; groupBy: string | null },
  viewId: string | null,
): TableViewState {
  return { filters: v.filters, sorts: sortsOf(v), search: v.search, viewId, groupBy: v.groupBy };
}

function hasParts(u: UrlTableState): boolean {
  return u.filters.length > 0 || u.sorts.length > 0 || !!u.search;
}

/**
 * Precedence: URL → user state → personal default view (own) → shared default view → empty.
 * - `v=` alone (no f/s/q) expands to that view (filters, sort, search, groupBy).
 * - `v=` with only `q` (no f, no s): the view's filters, sort and groupBy with the link's search laid over the view's own.
 * - `v=` with f or s (and any q): the URL parts are the whole state (absent parts are empty, not the view's); groupBy is
 *   the view's.
 * - `v=` naming an unknown view: viewId null; with other parts the URL still wins (groupBy from user state), alone it
 *   falls through to the next source.
 * - groupBy for URL state without a (known) view comes from user state; never from the URL.
 */
export function resolveInitialState(i: {
  url: UrlTableState | null;
  userState: UserTableState | null;
  views: ViewDTO[];
  userId: string;
}): { state: TableViewState; source: InitialStateSource } {
  const { url, userState, views, userId } = i;
  if (url) {
    const view = url.viewId ? views.find((v) => v.id === url.viewId) : undefined;
    if (view && !hasParts(url)) return { state: fromView(view), source: "url" };
    // A link that names a view and only a search (?v=V&q=text, no f, no s) is "this view, searched": the view's own filters and sort
    // stay, the link's search replaces the view's. (A view with its filters cleared is kept in the history entry, see use-table-state.)
    if (view && url.filters.length === 0 && url.sorts.length === 0) return { state: { ...fromView(view), search: url.search || null }, source: "url" };
    if (view || hasParts(url)) {
      return {
        state: {
          filters: url.filters,
          sorts: url.sorts,
          search: url.search || null,
          viewId: view ? view.id : null,
          groupBy: view ? view.groupBy : (userState?.groupBy ?? null),
        },
        source: "url",
      };
    }
  }
  if (userState) {
    return {
      state: {
        filters: userState.filters,
        sorts: sortsOf(userState),
        search: userState.search,
        viewId: userState.viewId,
        groupBy: userState.groupBy,
      },
      source: "user_state",
    };
  }
  const personal = views.find((v) => v.isDefault && v.scope === "personal" && (!userId || v.ownerId === userId));
  const shared = views.find((v) => v.isDefault && v.scope === "shared");
  const def = personal ?? shared;
  if (def) return { state: fromView(def), source: "default_view" };
  return { state: { ...EMPTY }, source: "empty" };
}

/**
 * Drops filter clauses and sort keys on columns that are unknown, deleted or hidden for the viewer
 * (`access.columns[key] === 'hidden'`). A group with any member on such a column is dropped whole (dropping one member
 * of an OR would narrow the result); `removed` counts dropped clauses, the members of dropped groups and dropped sort
 * keys. A groupBy on such a column is cleared too but not counted (it never comes from a shared link).
 */
export function pruneForAccess(
  state: TableViewState,
  columns: ColumnDTO[],
  access: Pick<MyAccessDTO, "columns">,
): { state: TableViewState; removed: number } {
  const usable = new Set(columns.filter((c) => c.deletedAt === null && access.columns[c.key] !== "hidden").map((c) => c.key));
  let removed = 0;
  const filters: FilterItem[] = [];
  for (const item of state.filters) {
    if (isFilterGroup(item)) {
      if (item.any.every((m) => usable.has(m.column))) filters.push(item);
      else removed += item.any.length;
    } else if (usable.has(item.column)) filters.push(item);
    else removed += 1;
  }
  const sorts = state.sorts.filter((k) => usable.has(k.column));
  removed += state.sorts.length - sorts.length;
  const groupOk = state.groupBy === null || usable.has(state.groupBy);
  return { state: { ...state, filters, sorts, groupBy: groupOk ? state.groupBy : null }, removed };
}

/** True when filters (groups included), sorts, search or groupBy differ from the view (no view: when any of them is set). */
export function isDirty(state: TableViewState, view: ViewDTO | null): boolean {
  const base = view ? fromView(view) : EMPTY;
  return (
    !jsonEqual(state.filters, base.filters) ||
    !jsonEqual(state.sorts, base.sorts) ||
    (state.search || null) !== (base.search || null) ||
    (state.groupBy ?? null) !== (base.groupBy ?? null)
  );
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = canonical(x);
    }
    return out;
  }
  return v;
}
