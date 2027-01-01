"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { RowDetailDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid/keys";
import { createSequenceGuard } from "@wb/core/table-grid/sequence";
import { useTableChanges } from "@wb/core/table-grid/use-table-changes";
import { useOps } from "@/components/ops-context";

/**
 * Keeps one open record fresh: when `row_changed` names this row (or the channel was down, an empty list), the row
 * detail is refetched behind a sequence ticket (a Follow toggle in flight keeps its optimistic state; an older answer never replaces a newer one, nor a row version the
 * cache already passed), and the record's activity and comments are refetched with it. Edits in progress live in the
 * panels' own state (cell entries, the edit form's draft), which a refreshed row does not touch.
 */
export function useRecordChanges(tableId: string, rowId: string, detailKey: readonly unknown[]) {
  const { workspaceId } = useOps();
  const platform = usePlatform();
  const qc = useQueryClient();
  const guard = React.useRef(createSequenceGuard());

  const onChange = React.useCallback(
    (rowIds: string[]) => {
      if (rowIds.length && !rowIds.includes(rowId)) return;
      const ticket = guard.current.next();
      platform
        .get<RowDetailDTO>(`/v1/tables/${tableId}/rows/${rowId}`)
        .then((fresh) => {
          if (!guard.current.isLatest(ticket)) return;
          qc.setQueryData<RowDetailDTO>(detailKey, (old) => (old && old.row.version > fresh.row.version ? old : old ? { ...fresh, following: old.following } : fresh));
          void qc.invalidateQueries({ queryKey: tk.row(tableId, rowId), predicate: (q) => q.queryKey[q.queryKey.length - 1] !== "detail" });
          void qc.invalidateQueries({ queryKey: tk.activity(tableId, rowId) });
        })
        .catch(() => undefined); // the next change or window focus refetches
    },
    [platform, qc, tableId, rowId, detailKey],
  );
  useTableChanges(workspaceId, tableId, onChange);
}
