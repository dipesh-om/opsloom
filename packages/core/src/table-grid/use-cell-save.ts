"use client";

import * as React from "react";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { ColumnDTO, ListRowsResult, RowDTO } from "@wb/types";
import { withSavedRowInPages } from "./details";
import { usePlatform } from "../platform/react";
import { cellErrorFrom, toWire } from "./cell-save";
import { cellKey, expectedVersionFor, freshestRow, raiseStarts, startVersionOf, resolveConflict as resolveConflictChoice, settleEntry, withEntry, type CellEntries, type CellEntry, type ConflictChoice } from "./cell-entries";
import { tk } from "./keys";
import { invalidateGroups } from "./group-cache";
export { cellKey, type CellEntry } from "./cell-entries";
import { createSequenceGuard, type SequenceGuard } from "./sequence";

export interface CellSaveOptions {
  /** Where a row lives outside the grid's cached lists (the record page's detail): its freshest known version. */
  readRow?(rowId: string): RowDTO | undefined;
  /** A newer row came back from the server (a save, or the current row of a conflict): store it where the host shows it. */
  onRow?(row: RowDTO): void;
}

/**
 * Inline cell saves (spec §3.2). `save` shows the value at once (optimistic), sends only the edited key with the row's
 * cached `version`, and on success replaces the cached row with the one returned (new version). Saves to one row run
 * one after another, so each carries the version the previous one produced. A failed save keeps the typed value with
 * its error until `revert` (Escape) or a new edit; a `version_conflict` waits for `resolveConflict`.
 */
export function useCellSave(tableId: string, opts: CellSaveOptions = {}) {
  const optsRef = React.useRef(opts);
  optsRef.current = opts;
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [entries, setEntries] = React.useState<CellEntries>(new Map());
  // The latest map, readable synchronously (a double click on a conflict button must act once)
  const latest = React.useRef<CellEntries>(entries);
  const chains = React.useRef(new Map<string, Promise<void>>());
  const guards = React.useRef(new Map<string, SequenceGuard>());
  // The row version each open editor started from (cell key → version). A remote change that lands while the editor is
  // open must not move the save to the new version: the save sends the old one and gets the conflict choice.
  const starts = React.useRef(new Map<string, number>());
  // Saves of a row still in flight (they bump the version themselves, so a later save follows the cache, not the start)
  const inflight = React.useRef(new Map<string, number>());

  const commitEntries = React.useCallback((next: CellEntries) => {
    if (next === latest.current) return;
    latest.current = next;
    setEntries(next);
  }, []);
  const put = React.useCallback((key: string, entry: CellEntry | null) => commitEntries(withEntry(latest.current, key, entry)), [commitEntries]);

  /** Puts a row into every cached list, unless the cache already holds a newer version of it. */
  const replaceRow = React.useCallback(
    (row: RowDTO) => {
      queryClient.setQueriesData<InfiniteData<ListRowsResult>>({ queryKey: tk.rows(tableId) }, (old) => withSavedRowInPages(old, row));
      invalidateGroups(queryClient, tableId);
      optsRef.current.onRow?.(row);
    },
    [queryClient, tableId],
  );

  const cachedRow = React.useCallback(
    (rowId: string): RowDTO | undefined => {
      let best: RowDTO | undefined;
      for (const [, data] of queryClient.getQueriesData<InfiniteData<ListRowsResult>>({ queryKey: tk.rows(tableId) })) {
        for (const page of data?.pages ?? []) {
          const hit = page.rows.find((r) => r.id === rowId);
          if (hit && (!best || hit.version > best.version)) best = hit;
        }
      }
      return freshestRow(best, optsRef.current.readRow?.(rowId));
    },
    [queryClient, tableId],
  );

  /** An editor opened on this cell: remember the row version it shows (`shownVersion`: the displayed row's, when not cached). */
  const beginEdit = React.useCallback(
    (rowId: string, columnKey: string, shownVersion?: number) => {
      const version = startVersionOf(cachedRow(rowId)?.version, shownVersion);
      if (version !== undefined) starts.current.set(cellKey(rowId, columnKey), version);
    },
    [cachedRow],
  );
  /** The editor closed (a save has already taken the remembered version). */
  const endEdit = React.useCallback((rowId: string, columnKey: string) => void starts.current.delete(cellKey(rowId, columnKey)), []);

  const save = React.useCallback(
    (row: RowDTO, col: ColumnDTO, value: unknown) => {
      const key = cellKey(row.id, col.key);
      const started = starts.current.get(key);
      starts.current.delete(key);
      const queued = (inflight.current.get(row.id) ?? 0) > 0;
      inflight.current.set(row.id, (inflight.current.get(row.id) ?? 0) + 1);
      let guard = guards.current.get(key);
      if (!guard) guards.current.set(key, (guard = createSequenceGuard()));
      const ticket = guard.next();
      put(key, { value, pending: true });
      const previous = chains.current.get(row.id) ?? Promise.resolve();
      const run = previous.then(async () => {
        // Sent with the version the previous save of this row produced
        const base = freshestRow(cachedRow(row.id), row)!;
        // The version the editor opened on, unless an earlier save of this row went first (then it is stale on purpose)
        const expectedVersion = expectedVersionFor(started, queued, base.version);
        try {
          const updated = await platform.patch<RowDTO>(`/v1/tables/${tableId}/rows/${row.id}`, {
            values: { [col.key]: toWire(col, value) },
            expectedVersion,
          });
          replaceRow(updated);
          // Only our own successful save: the row's other open editors start from its version. Never a refetch or a
          // conflict choice (the server's current row there includes someone else's change).
          raiseStarts(starts.current, updated.id, updated.version);
          // A newer save of this cell owns the entry now
          commitEntries(settleEntry(latest.current, key, guard.isLatest(ticket), null));
        } catch (err) {
          const error = cellErrorFrom(err, col.key)!;
          if (error.kind === "schema") void queryClient.invalidateQueries({ queryKey: tk.table(tableId) });
          commitEntries(settleEntry(latest.current, key, guard.isLatest(ticket), { value, pending: false, error }));
        } finally {
          const left = (inflight.current.get(row.id) ?? 1) - 1;
          if (left > 0) inflight.current.set(row.id, left);
          else inflight.current.delete(row.id);
        }
      });
      chains.current.set(row.id, run);
    },
    [platform, queryClient, tableId, put, commitEntries, replaceRow, cachedRow],
  );

  // Editors die with the host: nothing remembered outlives it
  React.useEffect(() => {
    const open = starts.current;
    return () => open.clear();
  }, []);

  /** Drops what a failed save left behind, showing the server's value again. */
  const revert = React.useCallback((rowId: string, columnKey: string) => put(cellKey(rowId, columnKey), null), [put]);

  /** `reload`: take the server's current row. `mine`: resend our value on top of the freshest version. Acts once per conflict. */
  const resolveConflict = React.useCallback(
    (rowId: string, col: ColumnDTO, choice: ConflictChoice) => {
      const key = cellKey(rowId, col.key);
      const res = resolveConflictChoice(latest.current.get(key), choice, cachedRow(rowId));
      if (res.action === "none") return;
      put(key, null);
      if (res.action === "drop") return;
      replaceRow(res.current);
      // save() reads the version from the cache, which now holds `current`
      if (res.action === "mine") save(res.current, col, res.value);
    },
    [put, replaceRow, save, cachedRow],
  );

  return { entries, save, revert, resolveConflict, beginEdit, endEdit };
}
