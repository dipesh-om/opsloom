import type { InfiniteData } from "@tanstack/react-query";
import type { ListRowsResult, RowDTO } from "@wb/types";

/** Row id → the column keys whose local value (a save in flight, a failed save, or an open editor) must survive a refetch. */
export type PendingCells = Map<string, Set<string>>;

/** How long row ids are gathered before one refetch (Task 16). */
export const CHANGE_DEBOUNCE_MS = 300;
/** The longest a first change waits while more keep arriving. */
export const CHANGE_MAX_WAIT_MS = 2000;

/**
 * The refetched rows replace the cached ones, except for the values of pending/editing cells, which keep the local
 * value. A cached row that is newer than the refetched one (a save finished while the request was in flight) is kept
 * whole. Order and membership follow `fresh` (a row that left the result is dropped, a new one appears).
 */
export function mergeRefetchedRows(cached: RowDTO[], fresh: RowDTO[], pending: PendingCells): RowDTO[] {
  const local = new Map(cached.map((r) => [r.id, r]));
  return fresh.map((row) => {
    const mine = local.get(row.id);
    if (!mine) return row;
    if (mine.version > row.version) return mine;
    const keys = pending.get(row.id);
    if (!keys?.size) return row;
    const values = { ...row.values };
    for (const k of keys) {
      if (k in mine.values) values[k] = mine.values[k];
      else delete values[k];
    }
    return { ...row, values };
  });
}

/** Whether any of `rowIds` has a pending/editing cell, so its refetched values were (partly) held back. */
export function heldBack(rowIds: Iterable<string>, pending: PendingCells): string[] {
  const out: string[] = [];
  for (const id of rowIds) if (pending.get(id)?.size) out.push(id);
  return out;
}

/** `mergeRefetchedRows` over a page set: `fresh` keeps its page layout and total. */
export function mergeRefetchedPages(
  cached: InfiniteData<ListRowsResult>,
  fresh: InfiniteData<ListRowsResult>,
  pending: PendingCells,
): InfiniteData<ListRowsResult> {
  const merged = mergeRefetchedRows(cached.pages.flatMap((p) => p.rows), fresh.pages.flatMap((p) => p.rows), pending);
  let at = 0;
  const pages = fresh.pages.map((p) => {
    const rows = merged.slice(at, at + p.rows.length);
    at += p.rows.length;
    return { ...p, rows };
  });
  return { ...fresh, pages };
}

export interface IdBatcher {
  add(id: string): void;
  /** Drops what is gathered and stops the timer (unmount). */
  cancel(): void;
}

/** Gathers ids and hands them over once, `delayMs` after the last one arrived (duplicates collapsed, order kept). */
export function createIdBatcher(flush: (ids: string[]) => void, delayMs = CHANGE_DEBOUNCE_MS, maxWaitMs = CHANGE_MAX_WAIT_MS): IdBatcher {
  let ids = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  const fire = () => {
    if (timer) clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);
    timer = maxTimer = null;
    const batch = [...ids];
    ids = new Set();
    if (batch.length) flush(batch);
  };
  return {
    add(id) {
      ids.add(id);
      if (timer) clearTimeout(timer);
      timer = setTimeout(fire, delayMs);
      // Steady activity must not postpone the refresh forever
      maxTimer ??= setTimeout(fire, maxWaitMs);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      if (maxTimer) clearTimeout(maxTimer);
      timer = maxTimer = null;
      ids = new Set();
    },
  };
}

/** The `{table_id,row_id,op,lsn}` broadcast: only ids and the commit position, never row data. */
export function rowIdOf(payload: unknown, tableId: string): { rowId: string; lsn: string | null } | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.row_id !== "string" || p.table_id !== tableId) return null;
  return { rowId: p.row_id, lsn: typeof p.lsn === "string" ? p.lsn : null };
}
