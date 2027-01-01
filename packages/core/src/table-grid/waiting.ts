import type { AvailableTransitionDTO, TaskDTO } from "@wb/types";

/** One waiting row's task: the transitions the signed-in user may take on it now (server order). */
export type WaitingTask = Pick<TaskDTO, "run" | "row" | "transitions">;

export const waitingKey = (rowId: string, statusColumnId: string | null | undefined): string => `${rowId}:${statusColumnId ?? ""}`;

/** The tasks of one table by row and status column. A task with no transition to take is not waiting. */
export function waitingByRow(items: readonly WaitingTask[], tableId: string): Map<string, WaitingTask> {
  const out = new Map<string, WaitingTask>();
  for (const t of items) {
    if (t.run.tableId !== tableId || !t.run.rowId || t.transitions.length === 0) continue;
    const key = waitingKey(t.run.rowId, t.run.statusColumnId);
    if (!out.has(key)) out.set(key, t);
  }
  return out;
}

/** The rows of the table that have a task, each once, in task order. */
export function waitingRowIds(items: readonly WaitingTask[], tableId: string): string[] {
  const ids = new Set<string>();
  for (const t of items) if (t.run.tableId === tableId && t.run.rowId && t.transitions.length > 0) ids.add(t.run.rowId);
  return [...ids];
}

/** The first transition the server lists is the main button (as on the record page); the rest go in "More actions". */
export function splitTransitions(transitions: readonly AvailableTransitionDTO[]): { main: AvailableTransitionDTO | null; more: AvailableTransitionDTO[] } {
  return { main: transitions[0] ?? null, more: transitions.slice(1) };
}

const count = new Intl.NumberFormat("en-US");

/** "2 of 4 rows" while a subset (the "Waiting on me" filter) is on; plain "2 rows" until the full total is known; null while unknown. */
export function rowSubsetLabel(shown: number | null | undefined, of: number | null | undefined): string | null {
  if (shown === null || shown === undefined || !Number.isFinite(shown) || shown < 0) return null;
  if (of === null || of === undefined || !Number.isFinite(of)) return `${count.format(shown)} ${shown === 1 ? "row" : "rows"}`;
  return `${count.format(shown)} of ${count.format(of)} ${of === 1 ? "row" : "rows"}`;
}

/** The `rowIds` query parameter of a subset: undefined (no restriction) or a comma list; an empty list is the empty string (no rows). */
/**
 * A read of one of the table's query routes. Without a row-id list it is the GET with the params as query string. With one
 * (hundreds of uuids do not fit a URL: the server answers 431 above ~16 KB of header) it is the POST `<path>/query` with
 * the same params as body, so the whole list is sent, never a cut one.
 */
export function readQuery<T>(platform: { get<T>(path: string, query?: Record<string, string>): Promise<T>; post<T>(path: string, body?: unknown, opts?: { read?: boolean }): Promise<T> }, path: string, params: Record<string, string>): Promise<T> {
  return params.rowIds ? platform.post<T>(`${path}/query`, params, { read: true }) : platform.get<T>(path, params);
}

export const rowIdsParam = (ids: readonly string[] | undefined): string | undefined => (ids ? ids.join(",") : undefined);

/** The gap between the Action cell's controls, in px. */
export const CONTROL_GAP = 4;

/**
 * The least width the named button must keep before the cell gives up the name for one menu. A button's padding and border take about
 * 26 px, so 64 px leaves roughly 42 px: the ellipsis and four or five letters, the least that still tells one action from another.
 * Narrower, a cut name identifies nothing and the single menu (every action, the main one first) is the better control.
 */
export const MIN_NAMED_WIDTH = 64;

export type ActionLayout = "full" | "cut" | "menu";

/**
 * How the Action cell draws its controls, from the cell's width and the widths the controls want: the named button and More actions
 * side by side ("full"), the same with the button's name cut by an ellipsis ("cut"), or one menu holding every action ("menu"). It
 * depends on these inputs only (no earlier answer), so a cell settles in one pass and cannot flip back and forth. `moreWidth` is 0
 * when there is no More actions button; `nameWidth` is the button's width with its whole name.
 */
export function actionLayout(i: { cellWidth: number; nameWidth: number; moreWidth: number }): ActionLayout {
  const room = i.cellWidth - (i.moreWidth > 0 ? i.moreWidth + CONTROL_GAP : 0);
  if (room < MIN_NAMED_WIDTH && i.nameWidth > room) return "menu";
  return i.nameWidth <= room ? "full" : "cut";
}
