import type * as React from "react";
import type { CellEditorProps } from "./cell-editor";

/** Inline editor kinds the grid ships. `member` is a `select` whose options carry people. */
export type GridEditorKind = "text" | "number" | "date" | "select" | "member" | "checkbox" | "custom";

export type GridOption = {
  value: string;
  label: string;
  /** Extra text matched by the search box. */
  keywords?: string[];
  icon?: React.ReactNode;
};

export type GridEditor = {
  kind: GridEditorKind;
  /** Options for select/member editors. */
  options?: GridOption[];
  placeholder?: string;
  /** `custom` only: renders the editor (it commits/cancels through the props, like the built-in ones). */
  render?: (props: CellEditorProps) => React.ReactNode;
  /**
   * `custom` only. Typing a printable key on the selected cell replaces the value (Excel-style) and the key arrives as
   * `initialText`. Default false: the editor opens on the existing value (long text, pickers), which is what a user
   * expects when they start typing into a cell that holds text they might want to keep. Built-in `text` and `number`
   * editors always take it; `date`, `select`, `member` and `checkbox` do not.
   */
  typeToReplace?: boolean;
};

/**
 * One column. Rendering is fully up to `cell`; the grid adds gridlines, sizing, pinning, sort, menus,
 * keyboard navigation and inline editing around it. Sorting and filtering are server-side: the grid only
 * reports intent through `onSortingChange` / `onFilterColumn`.
 */
export type DataGridColumn<T> = {
  id: string;
  /** Header text (also used in the columns popover and the header menu). */
  header: string;
  /** Plain value of the cell (for the default renderer, autosize and editors). */
  accessor?: (row: T) => unknown;
  /** Custom renderer. Defaults to `String(accessor(row) ?? "")`. */
  cell?: (ctx: { row: T; value: unknown; rowIndex: number }) => React.ReactNode;
  /** Initial width in px (default 160). */
  width?: number;
  /** Minimum width in px while resizing (default 60). */
  minWidth?: number;
  align?: "left" | "right" | "center";
  /** Header click / menu can sort by this column (default false). */
  sortable?: boolean;
  /** Header menu shows "Filter by this column" (default false). */
  filterable?: boolean;
  /** The user may hide the column (default true). */
  hideable?: boolean;
  /** Owned by the host, not the user: no column menu, no drag, no resize handle, and never reported through `onLayoutChange`. Pair it with `pinnedEnd`. */
  fixed?: boolean;
  /**
   * A `fixed` column the user may still resize: it gets a handle (on its left edge when pinned at the end), and the new width goes to `onResize`, never to
   * `onLayoutChange`: the host keeps it, the column's `width` is what is drawn. Double-clicking the handle does nothing.
   */
  resizable?: boolean;
  onResize?: (width: number) => void;
  /** Hidden until the user turns it on in the columns popover (when it isn't in the layout yet). */
  defaultHidden?: boolean;
  /**
   * `low`: the first columns to go when the grid is too narrow to show every column without scrolling sideways. The grid
   * then offers a visible "Show N more columns" button (not saved in the layout). Pinned columns never go. Default: always shown.
   */
  priority?: "low";
  /** Whether this row's cell may be edited inline (needs `editor` and `onCellEdit`). */
  editable?: (row: T) => boolean;
  /** The editor for this column (or per row). */
  editor?: GridEditor | ((row: T) => GridEditor | null);
  /** Value the editor starts from (default: accessor). */
  editValue?: (row: T) => unknown;
  /** Extra classes on every body cell of this column. */
  className?: string;
};

/** Per-cell save state: an error message, a request in flight, or a version conflict. */
export type GridCellState = { error?: string; pending?: boolean; conflict?: boolean };

/** Extra attributes for a body cell (e.g. `data-value`), by row and column id. */
export type GridCellAttrs<T> = (row: T, columnId: string) => Record<string, string>;

/** Column layout, in display order. Columns missing from the layout are appended in definition order. */
export type GridColumnState = { id: string; width?: number; pinned?: boolean; hidden?: boolean };
export type GridLayout = GridColumnState[];

export type GridSort = { id: string; desc: boolean };

export type GridRowOpenOptions = { newTab: boolean };
