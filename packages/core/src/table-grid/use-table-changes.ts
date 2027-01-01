"use client";

import * as React from "react";
import { realtimeTopics } from "@wb/types";
import { usePlatform } from "../platform/react";
import { getRealtime } from "../realtime/socket";
import { createIdBatcher, rowIdOf } from "./changes";

export { mergeRefetchedRows, CHANGE_DEBOUNCE_MS, type PendingCells } from "./changes";

/**
 * Listens to `row_changed` on the table's private channel and calls `onChange` with the changed row ids, batched
 * (300 ms debounce, 2 s at most, duplicates collapsed). Broadcasts carry ids only; the caller refetches through the
 * API. The payload's `lsn` raises the workspace min-LSN first, so the refetch reads at least that commit.
 *
 * If the socket drops, changes may be missed: when it resubscribes, `onChange([])` is called (an empty list means "anything may have changed"). Unmount releases the channel.
 * Pass `undefined` for `ws` until the workspace is known.
 */
export function useTableChanges(ws: string | undefined, tableId: string, onChange: (rowIds: string[]) => void): void {
  const platform = usePlatform();
  const onChangeRef = React.useRef(onChange);
  React.useEffect(() => {
    onChangeRef.current = onChange;
  });

  React.useEffect(() => {
    if (!ws || !tableId) return;
    const topic = realtimeTopics.table(ws, tableId);
    const batcher = createIdBatcher((ids) => onChangeRef.current(ids));
    // socket.io gateway (realtime/socket.ts): the socket client resubscribes after a drop and then resyncs ("anything may have changed")
    const off = getRealtime().subscribe(
      topic,
      "row_changed",
      (payload) => {
        const hit = rowIdOf(payload, tableId);
        if (!hit) return;
        if (hit.lsn) platform.raiseMinLsn(ws, hit.lsn);
        batcher.add(hit.rowId);
      },
      () => onChangeRef.current([]),
    );
    return () => {
      batcher.cancel();
      off();
    };
  }, [ws, tableId, platform]);
}
