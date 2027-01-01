"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { UserTableState } from "@wb/types";
import { usePlatform } from "../platform/react";
import { effectiveState, removedNotice } from "./effective";
import {
  parseTableSearchParams,
  resolveInitialState,
  toTableSearchParams,
  type TableUrlWarning,
  type TableViewState,
} from "./state";
import { useMe, useMyAccess, useTableMeta, useUserState, useViews } from "./use-table-query";
import { tk } from "./keys";
import { saveUserState, withPendingSaves } from "./user-state-saver";

/** A change of the view state is saved to the user's state this long after the last one. */
export const STATE_SAVE_DELAY_MS = 500;

const EMPTY: TableViewState = { filters: [], sorts: [], search: null, viewId: null, groupBy: null };
/** The key our entry of `history.state` sits under: the FULL state of that history entry (see `useTableState`). */
export const HISTORY_KEY = "wbTable";

export interface UseTableStateOptions {
  /** `'url+user'` (default): the URL and the caller's saved state. `'none'`: local only (a surface that must not touch either). */
  persist?: "url+user" | "none";
}

export interface UseTableState {
  state: TableViewState;
  /** Default history is `push` (a filter, sort or view change is a Back step); typing in search and layout use `replace`. */
  setState(next: TableViewState, o?: { history: "push" | "replace" }): void;
  /** The initial state is resolved (URL → saved state → default view → empty) and pruned for the viewer's access. */
  ready: boolean;
  /** Set when the link named columns the viewer cannot use ("1 filter was removed: column not available"). */
  notice: string | null;
  dismissNotice(): void;
}

/** The f/s/q/v part of a query string, normalised: two URLs with the same view state compare equal. */
function urlPart(search: string): string {
  const sp = new URLSearchParams(search);
  const out = new URLSearchParams();
  for (const k of ["f", "s", "q", "v"]) {
    const v = sp.get(k);
    if (v !== null && v !== "") out.set(k, v);
  }
  return out.toString();
}

const stateJson = (s: TableViewState) => JSON.stringify([s.filters, s.sorts, s.search || null, s.viewId, s.groupBy]);

function isViewState(v: unknown): v is TableViewState {
  const s = v as Partial<TableViewState> | null;
  return !!s && typeof s === "object" && Array.isArray(s.filters) && Array.isArray(s.sorts) && "search" in s && "viewId" in s;
}

/** The state stored with the current history entry, when it is the one this URL was written for. */
function storedState(): TableViewState | null {
  const stored = (window.history.state as Record<string, unknown> | null)?.[HISTORY_KEY];
  if (!isViewState(stored)) return null;
  return urlPart(window.location.search) === toTableSearchParams({ ...stored, groupBy: null }).toString() ? { ...EMPTY, ...stored } : null;
}

function writeUrl(state: TableViewState, mode: "push" | "replace"): void {
  const qs = toTableSearchParams(state, new URLSearchParams(window.location.search)).toString();
  const url = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
  // Next's patched history API keeps its own entry data; ours rides along. The FULL state is stored because the URL
  // cannot say "view V with everything cleared" (`?v=V` alone means the view's own filters).
  const data = { ...(window.history.state as Record<string, unknown> | null), [HISTORY_KEY]: state };
  if (mode === "push") window.history.pushState(data, "", url);
  else window.history.replaceState(data, "", url);
}

/**
 * The state of one table's view: filters, sort, search, group-by and the active saved view.
 * - On mount it resolves the initial state (URL, else the caller's saved state, else their default view, else a shared
 *   default, else empty), prunes it for the viewer's access (the notice says how many clauses were dropped, also those
 *   with no chip), and writes it to the URL with `replace`. Opening a link does not overwrite the user's saved state.
 * - `setState` writes the URL (`push` by default) and saves the state per user, 500 ms after the last change. Nothing is
 *   saved until the initial state is resolved and the saved state has loaded (else an empty first render would replace it).
 * - Back/Forward re-read the URL, or the full state stored with that history entry.
 * Give the component a `key` of the table id: a new table is a new state.
 */
export function useTableState(tableId: string, opts: UseTableStateOptions = {}): UseTableState {
  const persist = opts.persist ?? "url+user";
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const meta = useTableMeta(tableId);
  const access = useMyAccess(tableId);
  const userState = useUserState(tableId);
  const views = useViews(tableId);
  const me = useMe(meta.data?.workspaceId);

  const [state, setStateRaw] = React.useState<TableViewState>(EMPTY);
  const [ready, setReady] = React.useState(persist === "none");
  const [notice, setNotice] = React.useState<string | null>(null);
  const stateRef = React.useRef(state);
  const pathRef = React.useRef(""); // this table's page, set when the initial state is written

  const settled = (q: { isSuccess: boolean; isError: boolean }) => q.isSuccess || q.isError;
  const inputsReady = meta.isSuccess && access.isSuccess && settled(userState) && settled(views) && settled(me);
  // what the handlers below read: the newest data, without re-registering them
  const latest = React.useRef({ meta: meta.data, access: access.data, views: views.data ?? [], userId: me.data?.userId ?? userState.data?.userId ?? "", platform, queryClient });
  React.useEffect(() => {
    latest.current = { meta: meta.data, access: access.data, views: views.data ?? [], userId: me.data?.userId ?? userState.data?.userId ?? "", platform, queryClient };
  });
  const columns = meta.data?.columns;
  // the async retry of a save can outlive the page: it must not touch state or URL then
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // ---- the state, saved 500 ms after the last change ----
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const changed = React.useRef(false); // only a change the user made is saved, never the state a link opened with
  const flush = React.useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!changed.current) return;
    changed.current = false;
    const { meta: m, access: a, platform: p, queryClient: qc } = latest.current;
    if (persist !== "url+user" || !m || !a) return;
    // what is sent is what the viewer may use: the server refuses a clause on a hidden column
    const eff = effectiveState(stateRef.current, m.columns, a).state;
    saveUserState(qc, p, tableId, { filters: eff.filters, sorts: eff.sorts, search: eff.search, groupBy: eff.groupBy, viewId: eff.viewId }, {
      // the saved view can no longer be read: the page must not go on showing it as the active one
      onViewGone: (gone) => {
        if (!mounted.current || window.location.pathname !== pathRef.current || stateRef.current.viewId !== gone) return;
        const next = { ...stateRef.current, viewId: null };
        stateRef.current = next;
        setStateRaw(next);
        writeUrl(next, "replace");
      },
    });
  }, [persist, tableId]);
  const scheduleSave = React.useCallback(() => {
    changed.current = true;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, STATE_SAVE_DELAY_MS);
  }, [flush]);
  React.useEffect(() => () => flush(), [flush]);

  // ---- initial state ----
  const started = React.useRef(false);
  React.useEffect(() => {
    if (persist !== "url+user" || ready || started.current || !inputsReady || !columns || !access.data) return;
    started.current = true;
    const kept = storedState();
    const parsed = parseTableSearchParams(new URLSearchParams(window.location.search));
    const warnings: TableUrlWarning[] = kept ? [] : (parsed?.warnings ?? []);
    const saved = withPendingSaves(queryClient, tableId, userState.data ?? null);
    const initial =
      kept ?? resolveInitialState({ url: parsed?.state ?? null, userState: saved, views: views.data ?? [], userId: me.data?.userId ?? userState.data?.userId ?? "" }).state;
    const eff = effectiveState(initial, columns, access.data);
    stateRef.current = eff.state;
    setStateRaw(eff.state);
    setNotice(removedNotice(eff, warnings));
    pathRef.current = window.location.pathname;
    writeUrl(eff.state, "replace");
    setReady(true);
  }, [persist, ready, inputsReady, columns, access.data, queryClient, tableId, userState.data, views.data, me.data]);

  // ---- Back / Forward ----
  React.useEffect(() => {
    if (persist !== "url+user" || !ready) return;
    const path = pathRef.current;
    const onPop = () => {
      // Back out of this table (or into another page) is not a state of this table
      if (window.location.pathname !== path) return;
      const { meta: m, access: a, views: vs, userId, queryClient: qc } = latest.current;
      if (!m || !a) return;
      const parsed = parseTableSearchParams(new URLSearchParams(window.location.search));
      const next =
        storedState() ??
        // an entry without any of f/s/q/v is the empty state, not "whatever was saved last"
        (parsed
          ? resolveInitialState({ url: parsed.state, userState: withPendingSaves(qc, tableId, qc.getQueryData<UserTableState | null>(tk.userState(tableId))), views: vs, userId }).state
          : { ...EMPTY, groupBy: stateRef.current.groupBy });
      const eff = effectiveState(next, m.columns, a);
      if (stateJson(eff.state) === stateJson(stateRef.current)) return;
      stateRef.current = eff.state;
      setStateRaw(eff.state);
      setNotice(removedNotice(eff, parsed?.warnings));
      scheduleSave(); // the saved state follows what is shown
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [persist, ready, tableId, scheduleSave]);

  const setState = React.useCallback(
    (raw: TableViewState, o?: { history: "push" | "replace" }) => {
      // a view or a link can carry columns this viewer cannot use: they never enter the state
      const { meta: m, access: a } = latest.current;
      const eff = m && a ? effectiveState(raw, m.columns, a) : null;
      const next = eff ? eff.state : raw;
      if (eff) {
        const n = removedNotice(eff);
        if (n) setNotice(n);
      }
      if (stateJson(next) === stateJson(stateRef.current)) return;
      stateRef.current = next;
      setStateRaw(next);
      if (persist !== "url+user") return;
      writeUrl(next, o?.history ?? "push");
      scheduleSave();
    },
    [persist, scheduleSave],
  );
  const dismissNotice = React.useCallback(() => setNotice(null), []);

  // a table that cannot be loaded has no state to wait for: the grid shows its own error
  const failed = meta.isError || access.isError;
  return { state, setState, ready: ready || failed, notice, dismissNotice };
}
