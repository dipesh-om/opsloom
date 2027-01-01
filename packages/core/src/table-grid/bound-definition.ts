/** Where a form that must be bound to its table's columns stands: waiting for them, failed to get them, or ready. */
export type ColumnsGate = "none" | "loading" | "error" | "ready";

/**
 * The gate in front of a form bound to a table's columns (a column-bound field takes its type, options and link target from its column).
 * No table (a standalone run): nothing to wait for. Columns in hand: ready, even while a refresh runs. A failed request is an
 * error (shown with a Retry, never an endless spinner); a retry under way after a failure reads as loading again.
 */
export function columnsGate(q: { tableId: string; hasColumns: boolean; isError: boolean; isFetching: boolean }): ColumnsGate {
  if (!q.tableId) return "none";
  if (q.hasColumns) return "ready";
  if (q.isError && !q.isFetching) return "error";
  return "loading";
}
