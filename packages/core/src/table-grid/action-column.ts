import type { AvailableTransitionDTO, TableWorkflowDTO } from "@wb/types";
import { clampColumnWidth } from "@wb/ui/lib/table-contract";
import { canStart } from "./start-policy.ts";
import type { WaitingTask } from "./waiting.ts";

/**
 * The ops grid's Action column: not a data column (not in the schema, the saved layout, a view or an export), added by the grid
 * on the ops table page only and pinned at the right edge. Its cell shows what the signed-in user can do on the row now.
 */

/** A double underscore: column keys are lower-case words, so no table column can carry this id. */
export const ACTION_COLUMN_ID = "__action";

/** Default width in px: with More actions beside it the named button gets about 131 px, and a longer name is cut with an ellipsis. The person can resize it. */
export const ACTION_COLUMN_WIDTH = 180;

/** The cell's own horizontal padding (`px-2` on each side), its 1 px right border (the grid cell's `border-r`, inside its width: border-box), and More
 * actions' width: `size-7` with a mouse, `size-11` under a coarse pointer. */
export const ACTION_CELL_PADDING = 16;
export const ACTION_CELL_BORDER = 1;
export const ACTION_MORE_WIDTH = 28;
export const ACTION_MORE_WIDTH_TOUCH = 44;

/**
 * The narrowest a resize may leave the column: 129 px, the same for everyone. Under a coarse pointer More actions is 44 px, and 1 (border) + 16 (padding)
 * + 44 + 4 (gap) + 64 (`MIN_NAMED_WIDTH`) is 129; with a mouse the named button keeps 80 px. Either way it keeps at least `MIN_NAMED_WIDTH`, so a resize can never reach
 * the lone menu that a cell narrower than that shows, and the button still shows the first letters of its name before the ellipsis.
 */
export const ACTION_COLUMN_MIN_WIDTH = 129;

/** A width the person chose, kept between the minimum and the grid's usual maximum (whole pixels). */
export function clampActionWidth(width: number): number {
  return clampColumnWidth(width, ACTION_COLUMN_MIN_WIDTH);
}

/**
 * Where the column goes: nowhere (no waiting context, a read-only grid, nothing bound), pinned at the right edge (only while the "Waiting on me"
 * filter is on: the page is then about acting, so the button stays in view), or "scrolling": the last column, scrolled with the others.
 */
export function actionColumnPlacement(i: { waiting: boolean; readOnly: boolean; boundWorkflows: number; waitingFilterOn: boolean }): "none" | "pinned" | "scrolling" {
  if (!actionColumnWanted(i)) return "none";
  return i.waitingFilterOn ? "pinned" : "scrolling";
}

/** The column exists where the page can act: a waiting context (not the builder, a report or a "view as" preview), a writable grid and a bound workflow. */
export function actionColumnWanted(i: { waiting: boolean; readOnly: boolean; boundWorkflows: number }): boolean {
  return i.waiting && !i.readOnly && i.boundWorkflows > 0;
}

/** What a Status cell draws: with a waiting context (the actions live in the Action column) or read-only, the pill alone; otherwise the pill and its chevron menu. */
export function statusCellControls(i: { waiting: boolean; readOnly: boolean }): "pill" | "chevron" {
  return i.waiting || i.readOnly ? "pill" : "chevron";
}

export type ActionItem =
  | { kind: "transition"; columnId: string; task: WaitingTask; transition: AvailableTransitionDTO }
  | { kind: "start"; columnId: string; name: string };

export interface ActionGroup {
  columnId: string;
  /** The status column's label when the table has two or more bound columns; null when there is one (nothing to tell apart). */
  label: string | null;
  items: ActionItem[];
}

export interface RowActions {
  /** The first action in column order: the named button. Null: the cell is empty. */
  main: ActionItem | null;
  groups: ActionGroup[];
}

export interface RowActionsInput {
  row: { id: string; values: Record<string, unknown> };
  /** The table's status columns in column order (those without a bound workflow are skipped). */
  columns: readonly { id: string; key: string; label: string }[];
  bindings: readonly TableWorkflowDTO[];
  find(rowId: string, statusColumnId: string): WaitingTask | undefined;
  /** The reader's tasks have been read (or failed to): until then a row that is already running may have a task the grid has not seen. */
  tasksLoaded: boolean;
  /** Workflows the reader may start (the table access the grid already loads: no request per row). */
  startable: readonly string[];
}

/**
 * Per status column, in column order: the transitions of the reader's task on this row (server order, optional ones included; an optional one is never the named button, only in More actions, wb#1002),
 * or Start when the row has no state yet and the reader may start the workflow. A restart of a finished run and a row whose
 * only actions are optional (no task is made for them) give nothing: those stay on the record page.
 */
export function rowActions(i: RowActionsInput): RowActions {
  const bound = i.columns.filter((c) => i.bindings.some((b) => b.statusColumnId === c.id));
  const groups: ActionGroup[] = [];
  const startedAnywhere = bound.some((c) => {
    const v = i.row.values[c.key];
    return v !== null && v !== undefined && v !== "";
  });
  for (const col of bound) {
    const binding = i.bindings.find((b) => b.statusColumnId === col.id);
    const items: ActionItem[] = [];
    const task = i.find(i.row.id, col.id);
    if (task) for (const transition of task.transitions) items.push({ kind: "transition", columnId: col.id, task, transition });
    const state = (i.row.values[col.key] as string | null | undefined) ?? null;
    // Until the tasks are read, a row with any started status column may be waiting on the reader: its Start would turn into that action under the pointer.
    const mayOfferStart = i.tasksLoaded || !startedAnywhere;
    if (mayOfferStart && (state === null || state === "") && canStart(binding, null, state, i.startable)) {
      items.push({ kind: "start", columnId: col.id, name: bound.length > 1 ? `Start ${col.label}` : "Start" });
    }
    if (items.length > 0) groups.push({ columnId: col.id, label: bound.length > 1 ? col.label : null, items });
  }
  const main = groups.flatMap((g) => g.items).find((it) => it.kind === "start" || !it.transition.optional) ?? null;
  return { main, groups };
}

/** Every action, the main one first: the one menu of a cell too narrow for the button and More. */
export const allGroups = (m: RowActions): ActionGroup[] => m.groups;

/** The actions behind "More actions": all but the main one, a group left empty dropped. */
export function moreGroups(m: RowActions): ActionGroup[] {
  return m.groups.map((g) => ({ ...g, items: g.items.filter((it) => it !== m.main) })).filter((g) => g.items.length > 0);
}

export const actionKey = (it: ActionItem): string => (it.kind === "start" ? `start:${it.columnId}` : `${it.columnId}:${it.transition.key}`);
