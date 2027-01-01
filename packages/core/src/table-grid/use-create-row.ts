"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { RowDTO } from "@wb/types";
import { usePlatform } from "../platform/react";
import { createErrorsFrom, type CreateErrors } from "./cell-save";
import { tk } from "./keys";
import { invalidateGroups } from "./group-cache";

/** `row` when the row was created, else `errors`. */
export type CreateOutcome = { row: RowDTO; errors: null } | { row: null; errors: CreateErrors };

/**
 * `POST /v1/tables/:id/rows` for the inline draft row, the drawer's auto form and the chosen form. The caller passes the
 * id (a uuidv7 made when the draft opened, so file uploads can target the row before it exists) and the wire values.
 * One request at a time: a second `create` while one is running resolves to `null` and sends nothing. On success the table's row lists are
 * invalidated; on failure `errors` holds what to show and the row does not exist.
 */
export function useCreateRow(tableId: string) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const running = React.useRef(false);
  const [state, setState] = React.useState<{ pending: boolean; errors: CreateErrors | null }>({ pending: false, errors: null });

  const create = React.useCallback(
    async (id: string, values: Record<string, unknown>, formVersionId?: string): Promise<CreateOutcome | null> => {
      if (running.current) return null;
      running.current = true;
      setState({ pending: true, errors: null });
      try {
        const row = await platform.post<RowDTO>(`/v1/tables/${tableId}/rows`, { id, values, ...(formVersionId ? { formVersionId } : {}) });
        // when grouped this already refetched the rows; otherwise the plain invalidation is the only one
        if (!invalidateGroups(queryClient, tableId)) await queryClient.invalidateQueries({ queryKey: tk.rows(tableId) });
        setState({ pending: false, errors: null });
        return { row, errors: null };
      } catch (err) {
        const errors = createErrorsFrom(err);
        if (errors.code === "schema_changed") void queryClient.invalidateQueries({ queryKey: tk.table(tableId) });
        setState({ pending: false, errors });
        return { row: null, errors };
      } finally {
        running.current = false;
      }
    },
    [platform, queryClient, tableId],
  );

  const reset = React.useCallback(() => setState({ pending: false, errors: null }), []);
  return { create, reset, pending: state.pending, errors: state.errors };
}
