"use client";

import * as React from "react";
import {
  columnOrderingFeature,
  columnPinningFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  rowSelectionFeature,
  tableFeatures,
  useTable,
  type Cell,
  type Column,
  type ColumnDef,
  type Header,
  type Row,
  type RowData,
  type RowSelectionState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  EyeOffIcon,
  FilterIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  MoveHorizontalIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Skeleton } from "@wb/ui/components/skeleton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@wb/ui/components/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent } from "@wb/ui/components/popover";
import { clampColumnWidth } from "../../lib/table-contract";
import { TruncatedText } from "../truncated-text";
import { CellEditor } from "./cell-editor";
import { cellProblem } from "./cell-state";
import { DEFAULT_COLUMN_WIDTH, effectiveRowHeight, lowPriorityHidden, MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH, moveColumn, normalizeLayout, patchColumn, compactLayout, pinnedFirst, hiddenUnderPinned, hiddenUnderPinnedEnd, endPinnedIds, headerPinState, resizeHandles, withoutFixed, handleZIndex, PINNED_HEADER_Z, handlePlacement } from "./layout";
import type { DataGridColumn, GridCellAttrs, GridCellState, GridEditor, GridLayout, GridRowOpenOptions, GridSort } from "./types";

// The features the grid uses (sorting, filtering and paging are the server's: the rows arrive ready).
const gridFeatures = tableFeatures({
  columnOrderingFeature,
  columnPinningFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  rowSelectionFeature,
});
type GridFeatures = typeof gridFeatures;

const SELECT_ID = "__select__";
const SELECT_WIDTH = 36;

export type DataGridProps<T extends RowData> = {
  columns: DataGridColumn<T>[];
  data: T[];
  getRowId: (row: T, index: number) => string;

  /** Column order / widths / pinning / visibility (controlled). Omit for an uncontrolled layout. */
  layout?: GridLayout;
  onLayoutChange?: (layout: GridLayout) => void;

  /**
   * Column ids to pin at the right edge for now (a display state of the host: not in `layout`, never reported through `onLayoutChange`, no menu entry).
   * A column the layout hides or the user froze on the left is not pinned. Keyboard order and the active-cell scroll follow the screen.
   */
  pinnedEnd?: string[];
  /** Server-side sort (controlled). Header click cycles asc → desc → none; shift-click adds a key. */
  sorting?: GridSort[];
  onSortingChange?: (sorting: GridSort[]) => void;

  /** Adds the checkbox column. Selection is keyed by row id (controlled). */
  selectable?: boolean;
  selection?: Record<string, boolean>;
  onSelectionChange?: (selection: Record<string, boolean>) => void;

  /** Row click / Enter on a non-editable cell (Ctrl/Cmd/middle click → newTab). */
  onRowOpen?: (row: T, options: GridRowOpenOptions) => void;
  /** Inline edit committed. Update your data (optimistically) and persist; throw/reject to let the caller revert. */
  onCellEdit?: (row: T, columnId: string, value: unknown, move?: "down" | "right" | "left") => void | Promise<void>;
  /** Rows whose cell edits are reported even when the value is unchanged (an unsaved draft row: Enter finishes it). */
  commitUnchanged?: (row: T) => boolean;
  /** Header menu "Filter by this column" (superseded by `renderColumnFilter`; used only when that is absent). */
  onFilterColumn?: (columnId: string) => void;
  /**
   * Header menu "Filter…": the grid opens a popover anchored to the header cell once the menu has closed (the menu's
   * focus return is prevented, or the popover would see focus leave and close at once) and keeps it open until
   * `close()`, Esc or a click outside. It is keyed by the column only, so refetching data never remounts it.
   */
  renderColumnFilter?: (columnId: string, close: () => void) => React.ReactNode;

  /** Infinite scroll: called when the last rendered row is within 20 rows of the end. */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;

  /** First load: skeleton rows. */
  loading?: boolean;
  /** Shown under the header when there are no rows. */
  emptyState?: React.ReactNode;
  /** Row height in px (default 32; at least 44 on a coarse pointer). */
  rowHeight?: number;
  /** Total number of rows on the server (aria-rowcount); a negative value means unknown (aria-rowcount -1). */
  totalCount?: number;
  rowClassName?: (row: T) => string | undefined;
  /** Extra attributes on every body cell (e.g. `data-value`); merged after the grid's own. */
  cellAttrs?: GridCellAttrs<T>;
  /** Save state of a cell: renders an error outline + tooltip (`data-error`), a spinner (`data-pending`) or a conflict marker. */
  getCellState?: (row: T, columnId: string) => GridCellState | null | undefined;
  /** Escape on a focused, non-editing cell (revert what a failed save left behind). */
  onCellCancel?: (row: T, columnId: string) => void;
  /** The cell whose editor is open changed (`null` when none is): lets a host keep that cell's text when rows refresh. */
  onEditingChange?: (cell: { rowId: string; columnId: string } | null) => void;
  /** Small marker after the header label (e.g. a lock for read-only columns). */
  columnBadge?: (columnId: string) => React.ReactNode;
  /** `aria-label` of each row (e.g. its display id). */
  rowLabel?: (row: T) => string | undefined;
  /** One sort key only: a shift-click replaces the sort instead of adding a key. */
  singleSort?: boolean;
  /** "screen-reader" keeps the header row for assistive technology and draws nothing: a host draws one header for several grids. Default "visible". */
  header?: "visible" | "screen-reader";
  /** Sideways scroll shared by several grids (controlled). */
  scrollLeft?: number;
  onScrollLeftChange?: (left: number) => void;
  /** Replaces the header checkbox's own state and action, for a host whose rows live in several grids. */
  selectAll?: { checked: boolean | "indeterminate"; onChange: (checked: boolean) => void };
  /** With `header="screen-reader"`: Alt+ArrowDown or Shift+F10 on a cell opens nothing here and reports the column instead. */
  onHeaderMenuRequest?: (columnId: string) => void;
  /** Opens the header menu of this column. A new `nonce` asks again for the same column. */
  headerMenuRequest?: { columnId: string; nonce: number };
  /** Called when a column's Filter was applied (not escaped or clicked away) after a menu another grid asked for: the host re-places the focus once the rows settle. */
  onFilterApplied?: (columnId: string) => void;
  /** Puts the focus here: on the first row of this column once there are rows. A new `nonce` asks again. */
  focusRequest?: { columnId: string; nonce: number };
  "aria-label"?: string;
  className?: string;
};

type Active = { r: number; c: number };
type Editing = { rowId: string; colId: string; initialText?: string };

const COARSE = "(pointer: coarse)";
const subscribeCoarse = (cb: () => void) => {
  const mq = window.matchMedia(COARSE);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

/** The row height a grid with this `rowHeight` really draws on this device (44 px or more on a coarse pointer): for boxes that must size to the rows. */
export function useRowHeight(requested = 32): number {
  return effectiveRowHeight(requested, React.useSyncExternalStore(subscribeCoarse, () => window.matchMedia(COARSE).matches, () => false));
}

function resolveEditor<T>(col: DataGridColumn<T> | undefined, row: T): GridEditor | null {
  if (!col?.editor) return null;
  return typeof col.editor === "function" ? col.editor(row) : col.editor;
}

function canEdit<T>(col: DataGridColumn<T> | undefined, row: T, enabled: boolean): boolean {
  if (!enabled || !col?.editor || !col.editable) return false;
  return col.editable(row) && resolveEditor(col, row) !== null;
}

/** Reports a failing cell to the grid's live region when it first fails or its message changes. */
function ProblemAnnouncer({ id, text, onAnnounce }: { id: string; text: string; onAnnounce: (id: string, t: string) => void }) {
  React.useEffect(() => onAnnounce(id, text), [id, text, onAnnounce]);
  return null;
}

function defaultText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/**
 * Excel-grade data grid on TanStack Table + Virtual: 32px rows with gridlines, sticky header, resizable /
 * draggable / pinnable / hideable columns, a header ⋯ menu, keyboard navigation (arrows, Home/End, PageUp/
 * Down, Enter/F2 edit, Esc cancel, Space select, Alt+ArrowDown / Shift+F10 column menu), a checkbox column, inline editors, infinite scroll and
 * skeleton/empty states. Sorting and filtering stay on the server: the grid reports intent only.
 *
 * Put it in a flex column with a bounded height; it scrolls itself.
 */
export function DataGrid<T extends RowData>(props: DataGridProps<T>) {
  const {
    columns,
    data,
    getRowId,
    sorting = [],
    onSortingChange,
    selectable = false,
    selection = {},
    onSelectionChange,
    onRowOpen,
    onCellEdit,
    commitUnchanged,
    onFilterColumn,
    renderColumnFilter,
    hasMore,
    loadingMore,
    onLoadMore,
    loading,
    emptyState,
    rowHeight: rowHeightProp = 32,
    totalCount,
    rowClassName,
    cellAttrs,
    columnBadge,
    getCellState,
    onCellCancel,
    onEditingChange,
    rowLabel,
    singleSort = false,
    pinnedEnd: pinnedEndProp,
    className,
    header: headerMode = "visible",
    scrollLeft: scrollLeftProp,
    onScrollLeftChange,
    selectAll,
    onHeaderMenuRequest,
    headerMenuRequest,
    onFilterApplied,
    focusRequest,
  } = props;
  const headerHidden = headerMode === "screen-reader";

  // ---- Layout (controlled or internal) ----
  const [innerLayout, setInnerLayout] = React.useState<GridLayout>([]);
  const layoutInput = props.layout ?? innerLayout;
  const layout = React.useMemo(() => normalizeLayout(columns, layoutInput), [columns, layoutInput]);
  const setLayout = React.useCallback(
    (next: GridLayout) => {
      const compact = withoutFixed(compactLayout(next), columns);
      if (props.onLayoutChange) props.onLayoutChange(compact);
      if (!props.layout) setInnerLayout(compact);
    },
    [props, columns],
  );
  // Live width while dragging a resize handle (committed to the layout on release).
  const [dragWidth, setDragWidth] = React.useState<{ id: string; width: number } | null>(null);

  const colById = React.useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);

  const columnDefs = React.useMemo<ColumnDef<GridFeatures, T>[]>(() => {
    const defs: ColumnDef<GridFeatures, T>[] = columns.map((c) => ({
      id: c.id,
      header: c.header,
      accessorFn: c.accessor ? (row: T) => c.accessor!(row) : undefined,
      size: c.width ?? DEFAULT_COLUMN_WIDTH,
      minSize: Math.max(c.minWidth ?? MIN_COLUMN_WIDTH, MIN_COLUMN_WIDTH),
      maxSize: MAX_COLUMN_WIDTH,
    }));
    if (selectable) defs.unshift({ id: SELECT_ID, header: "", size: SELECT_WIDTH, minSize: SELECT_WIDTH, maxSize: SELECT_WIDTH });
    return defs;
  }, [columns, selectable]);

  // v9's selection state only holds the selected rows (`true`); the grid's prop may carry explicit `false` entries.
  const selectedRows = React.useMemo<RowSelectionState>(() => {
    const out: RowSelectionState = {};
    for (const [id, on] of Object.entries(selection)) if (on) out[id] = true;
    return out;
  }, [selection]);

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = React.useState<{ w: number; h: number; o: number } | undefined>(undefined);
  // Hiding is decided on the outer width (scrollbar included) so the notice row toggling a vertical scrollbar cannot flip the result back and forth.
  const viewportWidth = viewport?.o;
  // Sideways-scroll cue: which edges still have columns beyond them.
  const [edges, setEdges] = React.useState({ left: false, right: false });
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const read = () => {
      setViewport((v) => (v && v.w === el.clientWidth && v.h === el.clientHeight && v.o === el.offsetWidth ? v : { w: el.clientWidth, h: el.clientHeight, o: el.offsetWidth }));
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    };
    read();
    el.addEventListener("scroll", read, { passive: true });
    const ro = new ResizeObserver(read);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", read);
      ro.disconnect();
    };
  }, []);
  // Low-priority columns the grid hides because it is too narrow; the user can show them (local, not in the saved layout).
  const [showAllColumns, setShowAllColumns] = React.useState(false);
  const lowIds = React.useMemo(() => {
    const sortedIds = new Set(sorting.map((x) => x.id));
    // A column the rows are sorted by stays visible: its header is the only place the sort shows.
    return lowPriorityHidden(columns, layout, viewportWidth, false, selectable ? SELECT_WIDTH : 0).filter((id) => !sortedIds.has(id));
  }, [columns, layout, viewportWidth, selectable, sorting]);
  const autoHidden = React.useMemo(() => (showAllColumns ? new Set<string>() : new Set(lowIds)), [lowIds, showAllColumns]);

  const tableState = React.useMemo(() => {
    const order = layout.map((c) => c.id);
    const visibility: Record<string, boolean> = {};
    const sizing: Record<string, number> = {};
    const pinned: string[] = [];
    for (const c of layout) {
      visibility[c.id] = !c.hidden && !autoHidden.has(c.id);
      const def = colById.get(c.id);
      const min = def?.minWidth ?? MIN_COLUMN_WIDTH;
      const w = dragWidth?.id === c.id ? dragWidth.width : (c.width ?? def?.width ?? DEFAULT_COLUMN_WIDTH);
      sizing[c.id] = clampColumnWidth(w, min);
      if (c.pinned && !c.hidden && !autoHidden.has(c.id)) pinned.push(c.id);
    }
    if (selectable) {
      sizing[SELECT_ID] = SELECT_WIDTH;
      visibility[SELECT_ID] = true;
    }
    return {
      columnOrder: selectable ? [SELECT_ID, ...order] : order,
      columnVisibility: visibility,
      columnSizing: sizing,
      columnPinning: { start: selectable ? [SELECT_ID, ...pinned] : pinned, end: endPinnedIds(layout, autoHidden, pinnedEndProp) },
      rowSelection: selectedRows,
    };
  }, [layout, colById, dragWidth, selectable, selectedRows, autoHidden, pinnedEndProp]);

  const table = useTable({
    features: gridFeatures,
    data,
    columns: columnDefs,
    getRowId: (row, index) => getRowId(row, index),
    state: tableState,
    enableRowSelection: selectable,
    enableColumnPinning: true,
    onRowSelectionChange: (updater) => {
      const next = typeof updater === "function" ? updater(selectedRows) : updater;
      onSelectionChange?.(next);
    },
  });

  const rows = table.getRowModel().rows;
  // in the order a row draws them (pinned first): the active cell's index and the keyboard menu's column must agree with what is on screen
  const leafColumns = table.getVisibleLeafColumns();
  const handleEdge = React.useMemo(
    () =>
      resizeHandles(
        leafColumns.map((c) => c.id),
        tableState.columnPinning.end,
        new Set(columns.filter((c) => c.resizable).map((c) => c.id)),
        new Set(columns.filter((c) => c.fixed).map((c) => c.id)),
      ),
    [leafColumns, tableState.columnPinning.end, columns],
  );
  const pinnedStart = tableState.columnPinning.start;
  const pinnedEnd = tableState.columnPinning.end;
  const visibleColumns = React.useMemo(() => pinnedFirst(leafColumns, pinnedStart, pinnedEnd), [leafColumns, pinnedStart, pinnedEnd]);
  const totalWidth = table.getTotalSize();

  // ---- Virtualisation ----
  const coarse = React.useSyncExternalStore(subscribeCoarse, () => window.matchMedia(COARSE).matches, () => false);
  const rowHeight = effectiveRowHeight(rowHeightProp, coarse);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 12,
  });
  // estimateSize is read lazily; re-measure when the row height changes (coarse pointer toggles).
  React.useEffect(() => virtualizer.measure(), [rowHeight, virtualizer]);
  const virtualRows = virtualizer.getVirtualItems();
  const lastIndex = virtualRows.length ? virtualRows[virtualRows.length - 1].index : -1;

  React.useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMore) return;
    if (rows.length === 0 || lastIndex >= rows.length - 20) onLoadMore();
  }, [lastIndex, rows.length, hasMore, loadingMore, onLoadMore]);

  // ---- Keyboard navigation + editing ----
  const [active, setActive] = React.useState<Active | null>(null);
  // With no rows there is no cell to mark, so the header row is the cursor's home: ArrowLeft/Right pick a column and Alt+ArrowDown (or Enter) opens its menu.
  const [headerCol, setHeaderCol] = React.useState(0);
  // The columns the header cursor can rest on (not the select checkbox) and the one it is on: the ring, the active descendant and the keys all read this one value, so a cursor that starts on the checkbox column shows on the first usable one.
  const headerUsable = visibleColumns.map((col, i) => (col.id === SELECT_ID ? -1 : i)).filter((i) => i >= 0);
  const headerAt = headerUsable.includes(headerCol) ? headerCol : headerUsable[0];
  const [editing, setEditing] = React.useState<Editing | null>(null);
  // One polite live region for failed cell saves (U15); each failing cell reports itself once, on mount or change.
  const [problemNote, setProblemNote] = React.useState({ text: "", flip: false });
  // What was last announced per cell, so scrolling a failed row back into view stays quiet; cleared when it recovers.
  const announced = React.useRef(new Map<string, string>());
  const announceProblem = React.useCallback((key: string, text: string) => {
    if (announced.current.get(key) === text) return;
    announced.current.set(key, text);
    // The trailing no-break space makes a repeated message a text change, which is what a live region needs.
    setProblemNote((n) => ({ text, flip: !n.flip }));
  }, []);
  const [focused, setFocused] = React.useState(false);
  const editingRowId = editing?.rowId;
  const editingColId = editing?.colId;
  React.useEffect(() => {
    onEditingChange?.(editingRowId !== undefined && editingColId !== undefined ? { rowId: editingRowId, columnId: editingColId } : null);
    return () => onEditingChange?.(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingRowId, editingColId]);
  // Header ⋯ menu opened from the keyboard (Alt+ArrowDown / Shift+F10 on a cell) for the active column.
  const [menuCol, setMenuCol] = React.useState<string | null>(null);
  const menuFromKeyboard = React.useRef(false);
  // A host asked for this column's menu (its own cell's shortcut, reported by another grid): a new nonce asks again.
  const returnFocus = React.useRef<HTMLElement | null>(null);
  const handledRequest = React.useRef(headerMenuRequest?.nonce);
  const requestNonce = headerMenuRequest?.nonce;
  const requestColumn = headerMenuRequest?.columnId;
  React.useEffect(() => {
    if (requestNonce === undefined || requestNonce === handledRequest.current || !requestColumn) return;
    handledRequest.current = requestNonce;
    if (!visibleColumns.some((c) => c.id === requestColumn)) return; // a column this grid hides: no trigger to open
    menuFromKeyboard.current = true;
    returnFocus.current = document.activeElement instanceof HTMLElement && document.activeElement !== scrollRef.current ? document.activeElement : null;
    setMenuCol(requestColumn);
  }, [requestNonce, requestColumn]);
  // The column whose filter popover is open, and the one chosen in the menu that opens it when the menu has closed.
  const [filterCol, setFilterCol] = React.useState<string | null>(null);
  const pendingFilter = React.useRef<string | null>(null);
  const closedOutside = React.useRef(false);
  const filterApplied = React.useRef(false);
  const gridId = React.useId();

  const clampActive = React.useCallback(
    (a: Active): Active => ({
      r: Math.max(0, Math.min(rows.length - 1, a.r)),
      c: Math.max(0, Math.min(visibleColumns.length - 1, a.c)),
    }),
    [rows.length, visibleColumns.length],
  );

  // Keep the active cell on the same column when columns appear or vanish; if its column went, clamp.
  const visibleKey = visibleColumns.map((c) => c.id).join("|");
  const activeColId = React.useRef<string | null>(null);
  React.useEffect(() => {
    // read now: the updater below runs at the next render, after the effect further down has already written the id of whatever column now sits at the old index
    const prevId = activeColId.current;
    setActive((a) => {
      if (!a) return a;
      const idx = prevId ? visibleColumns.findIndex((c) => c.id === prevId) : a.c;
      const c = idx >= 0 ? idx : Math.max(0, Math.min(visibleColumns.length - 1, a.c));
      return c === a.c ? a : { ...a, c };
    });
  }, [visibleKey]); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => {
    activeColId.current = active ? (visibleColumns[active.c]?.id ?? null) : null;
  }, [active, visibleColumns]);

  const focusGrid = () => scrollRef.current?.focus({ preventScroll: true });

  // A host asked for the focus here (after a filter changed the rows): the first row of the column, as soon as there is one.
  const handledFocus = React.useRef(focusRequest?.nonce);
  const focusNonce = focusRequest?.nonce;
  const focusColumn = focusRequest?.columnId;
  React.useEffect(() => {
    if (focusNonce === undefined || focusNonce === handledFocus.current) return;
    if (rows.length === 0) return; // wait for the rows
    handledFocus.current = focusNonce;
    const c = Math.max(0, visibleColumns.findIndex((col) => col.id === focusColumn));
    setActive({ r: 0, c });
    virtualizer.scrollToIndex(0, { align: "auto" });
    focusGrid();
  }, [focusNonce, focusColumn, rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Shared sideways scroll: follow the prop, and report only a position the prop does not already hold (two grids never push each other for ever).
  const scrollLeftRef = React.useRef({ prop: scrollLeftProp, report: onScrollLeftChange });
  scrollLeftRef.current = { prop: scrollLeftProp, report: onScrollLeftChange };
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && scrollLeftProp !== undefined && Math.abs(el.scrollLeft - scrollLeftProp) > 0.5) el.scrollLeft = scrollLeftProp;
  }, [scrollLeftProp, totalWidth]);
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const { prop, report } = scrollLeftRef.current;
      if (report && (prop === undefined || Math.abs(el.scrollLeft - prop) > 0.5)) report(el.scrollLeft);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const move = React.useCallback(
    (a: Active) => {
      if (rows.length === 0 || visibleColumns.length === 0) return;
      const next = clampActive(a);
      setActive(next);
      virtualizer.scrollToIndex(next.r, { align: "auto" });
    },
    [clampActive, rows.length, virtualizer, visibleColumns.length],
  );

  const columnsRef = React.useRef(visibleColumns);
  columnsRef.current = visibleColumns;
  // Keep the active cell horizontally in view.
  React.useEffect(() => {
    if (!active) return;
    const el = document.getElementById(`${gridId}-${active.r}-${active.c}`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // scrollIntoView does not know the pinned columns are sticky: a cell scrolled to the left edge sits under them
    const scroller = scrollRef.current;
    const cols = columnsRef.current;
    const col = cols[active.c];
    if (!el && scroller && col && !col.getIsPinned()) {
      // The row is not drawn yet (Ctrl+End jumps to a row the virtualizer has not rendered): the column's place comes from the column sizes, so the sideways scroll does not wait for the cell
      const pinned = cols.filter((c) => c.getIsPinned() === "start").reduce((w, c) => w + c.getSize(), 0);
      const pinnedAtEnd = cols.filter((c) => c.getIsPinned() === "end").reduce((w, c) => w + c.getSize(), 0);
      const left = cols.slice(0, active.c).reduce((w, c) => w + c.getSize(), 0);
      const right = left + col.getSize();
      if (left - pinned < scroller.scrollLeft) scroller.scrollLeft = left - pinned;
      else if (right > scroller.scrollLeft + scroller.clientWidth - pinnedAtEnd) scroller.scrollLeft = right - scroller.clientWidth + pinnedAtEnd;
      return;
    }
    if (!el || !scroller || !col || col.getIsPinned()) return;
    const pinnedEdge = scroller.getBoundingClientRect().left + cols.filter((c) => c.getIsPinned() === "start").reduce((w, c) => w + c.getSize(), 0);
    scroller.scrollLeft -= hiddenUnderPinned(el.getBoundingClientRect().left, pinnedEdge);
    // the end-pinned columns cover the right of the viewport the same way (only when there are some), but never so far that this cell's left edge goes under the start-pinned ones
    const endWidth = cols.filter((c) => c.getIsPinned() === "end").reduce((w, c) => w + c.getSize(), 0);
    if (endWidth > 0) {
      const box = el.getBoundingClientRect();
      const endEdge = scroller.getBoundingClientRect().left + scroller.clientWidth - endWidth;
      scroller.scrollLeft += hiddenUnderPinnedEnd(box.right, endEdge, Math.max(0, box.left - pinnedEdge));
    }
  }, [active, gridId, visibleKey]); // visibleKey: hiding a column shrinks the grid and the browser moves scrollLeft, so the active cell is brought back clear of the sticky columns

  const startEdit = (r: number, c: number, initialText?: string): boolean => {
    const row = rows[r];
    const column = visibleColumns[c];
    if (!row || !column) return false;
    const def = colById.get(column.id);
    if (!canEdit(def, row.original, !!onCellEdit)) return false;
    const editor = resolveEditor(def, row.original)!;
    if (editor.kind === "checkbox") {
      const current = (def!.editValue ?? def!.accessor)?.(row.original);
      void Promise.resolve(onCellEdit!(row.original, column.id, !current)).catch(() => {});
      return true;
    }
    setEditing({ rowId: row.id, colId: column.id, initialText: editor.kind === "text" || editor.kind === "number" || (editor.kind === "custom" && editor.typeToReplace) ? initialText : undefined });
    return true;
  };

  const isCheckboxCell = (r: number, c: number): boolean => {
    const row = rows[r];
    const column = visibleColumns[c];
    const def = column && colById.get(column.id);
    return !!(row && def && canEdit(def, row.original, !!onCellEdit) && resolveEditor(def, row.original)?.kind === "checkbox");
  };
  const startEditCheckbox = (r: number, c: number): boolean => isCheckboxCell(r, c) && startEdit(r, c);

  const commitEdit = (row: Row<GridFeatures, T>, colId: string, value: unknown, moveDir?: "down" | "right" | "left") => {
    setEditing(null);
    const def = colById.get(colId);
    const before = (def?.editValue ?? def?.accessor)?.(row.original);
    const same = JSON.stringify(before ?? null) === JSON.stringify(value ?? null);
    if (!same || (moveDir === "down" && commitUnchanged?.(row.original))) void Promise.resolve(onCellEdit?.(row.original, colId, value, moveDir)).catch(() => {});
    focusGrid();
    if (active && moveDir) {
      if (moveDir === "down") move({ r: active.r + 1, c: active.c });
      else if (moveDir === "right") move({ r: active.r, c: active.c + 1 });
      else move({ r: active.r, c: active.c - 1 });
    }
  };

  const toggleRow = (row: Row<GridFeatures, T>) => {
    if (!selectable) return;
    onSelectionChange?.({ ...selection, [row.id]: !selection[row.id] });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (editing) return;
    if (e.target !== scrollRef.current) return; // keys inside menus/checkboxes
    const a = active ?? { r: 0, c: 0 };
    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 320) / rowHeight) - 2);
    if (rows.length === 0 && !headerHidden) {
      const usable = headerUsable;
      const at = headerAt;
      // Only the keys that move the header cursor or open its menu are taken; every other key goes on to the code below, as it did before the header had a cursor.
      if (at !== undefined && (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "Home" || e.key === "End")) {
        e.preventDefault();
        const step = (d: number) => usable[Math.min(usable.length - 1, Math.max(0, usable.indexOf(at) + d))]!;
        setHeaderCol(e.key === "Home" ? usable[0]! : e.key === "End" ? usable[usable.length - 1]! : step(e.key === "ArrowRight" ? 1 : -1));
        return;
      }
      if (at !== undefined && (e.key === "Enter" || e.key === "ContextMenu" || (e.altKey && e.key === "ArrowDown") || (e.shiftKey && e.key === "F10"))) {
        e.preventDefault();
        menuFromKeyboard.current = true;
        returnFocus.current = null; // nothing to give the focus back to but the strip itself, with the cursor still on this column
        setHeaderCol(at);
        setMenuCol(visibleColumns[at]!.id);
        return;
      }
    }
    if (active && ((e.altKey && e.key === "ArrowDown") || (e.shiftKey && e.key === "F10") || e.key === "ContextMenu")) {
      const col = visibleColumns[active.c];
      if (col && col.id !== SELECT_ID && !(headerHidden && !onHeaderMenuRequest)) {
        e.preventDefault();
        if (headerHidden) onHeaderMenuRequest?.(col.id);
        else {
          menuFromKeyboard.current = true;
          setMenuCol(col.id);
        }
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        return move(active ? { r: a.r + 1, c: a.c } : a);
      case "ArrowUp":
        e.preventDefault();
        return move({ r: a.r - 1, c: a.c });
      case "ArrowRight":
        e.preventDefault();
        return move({ r: a.r, c: a.c + 1 });
      case "ArrowLeft":
        e.preventDefault();
        return move({ r: a.r, c: a.c - 1 });
      case "Home":
        e.preventDefault();
        move(e.ctrlKey || e.metaKey ? { r: 0, c: 0 } : { r: a.r, c: 0 });
        // the first column is pinned (the select checkbox) or already at the left edge: the active-cell scroll leaves the sideways position alone, so the start is written here, the mirror of End
        if (scrollRef.current) scrollRef.current.scrollLeft = 0;
        return;
      case "End":
        e.preventDefault();
        return move(e.ctrlKey || e.metaKey ? { r: rows.length - 1, c: visibleColumns.length - 1 } : { r: a.r, c: visibleColumns.length - 1 });
      case "PageDown":
        e.preventDefault();
        return move({ r: a.r + page, c: a.c });
      case "PageUp":
        e.preventDefault();
        return move({ r: a.r - page, c: a.c });
      case " ": {
        e.preventDefault();
        // Space on an editable checkbox toggles it; anywhere else it selects the row
        if (active && startEditCheckbox(a.r, a.c)) return;
        const row = rows[a.r];
        if (row) toggleRow(row);
        if (!active) move(a);
        return;
      }
      case "Enter":
      case "F2": {
        e.preventDefault();
        if (!active) return move(a);
        if (startEdit(a.r, a.c)) return;
        const row = rows[a.r];
        if (row && e.key === "Enter") onRowOpen?.(row.original, { newTab: e.ctrlKey || e.metaKey });
        return;
      }
      case "Escape":
        if (active) {
          e.preventDefault();
          const row = rows[active.r];
          const col = visibleColumns[active.c];
          if (row && col && col.id !== SELECT_ID) onCellCancel?.(row.original, col.id);
          setActive(null);
        }
        return;
      default:
        if (active && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          if (isCheckboxCell(a.r, a.c)) return; // typing must never flip a checkbox
          if (startEdit(a.r, a.c, e.key)) e.preventDefault();
        }
    }
  };

  // ---- Column interactions ----
  const sortOf = (id: string) => sorting.find((s) => s.id === id);
  const sortAria = (id: string) => {
    const sort = sortOf(id);
    return sort ? (sort.desc ? ("descending" as const) : ("ascending" as const)) : colById.get(id)?.sortable ? ("none" as const) : undefined;
  };
  const setSort = (id: string, dir: "asc" | "desc" | null, additive = false) => {
    if (!onSortingChange) return;
    const rest = additive && !singleSort ? sorting.filter((s) => s.id !== id) : [];
    onSortingChange(dir ? [...rest, { id, desc: dir === "desc" }] : rest);
  };
  const cycleSort = (id: string, additive: boolean) => {
    const cur = sortOf(id);
    setSort(id, !cur ? "asc" : !cur.desc ? "desc" : null, additive);
  };

  const autosize = (id: string) => {
    // A grid with no rows of its own (a host's header strip) measures the cells of the grids around it.
    const root = rows.length === 0 ? (scrollRef.current?.closest<HTMLElement>("[data-autosize-scope]") ?? scrollRef.current) : scrollRef.current;
    if (!root) return;
    let max = 0;
    root.querySelectorAll<HTMLElement>(`[data-col="${CSS.escape(id)}"] [data-cell-content]`).forEach((el) => {
      max = Math.max(max, el.scrollWidth);
    });
    const def = colById.get(id);
    const width = clampColumnWidth(Math.ceil(max) + 24, def?.minWidth);
    setLayout(patchColumn(layout, id, { width }));
  };

  const startResize = (e: React.PointerEvent, column: Column<GridFeatures, T>, edge: "left" | "right") => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = column.getSize();
    const def = colById.get(column.id);
    const min = def?.minWidth ?? MIN_COLUMN_WIDTH;
    // a handle on the left edge (a column pinned at the right) widens the column as it is dragged left
    const sign = edge === "left" ? -1 : 1;
    let width = startW;
    const onMove = (ev: PointerEvent) => {
      width = clampColumnWidth(startW + sign * (ev.clientX - startX), min);
      setDragWidth({ id: column.id, width });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragWidth(null);
      if (width === startW) return;
      // a host-owned column keeps its own width: it never goes through the layout the grid reports
      if (def?.fixed) def.onResize?.(width);
      else setLayout(patchColumn(layout, column.id, { width }));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const [dragOver, setDragOver] = React.useState<{ id: string; after: boolean } | null>(null);

  // ---- Render helpers ----
  const pinnedStyle = (column: Column<GridFeatures, T>): React.CSSProperties =>
    column.getIsPinned() === "start"
      ? { position: "sticky", insetInlineStart: column.getStart("start"), zIndex: 2 }
      : column.getIsPinned() === "end"
        ? { position: "sticky", insetInlineEnd: column.getAfter("end"), zIndex: 2 }
        : {};
  const isLastPinned = (column: Column<GridFeatures, T>) =>
    column.getIsPinned() === "start" && column.getIsLastColumn("start");
  // the edge of the end-pinned columns that content scrolls under: a shadow on their left while there is more to scroll to the right of them
  const isFirstPinnedEnd = (column: Column<GridFeatures, T>) =>
    edges.right && column.getIsPinned() === "end" && column.getIsFirstColumn("end");
  const PIN_END_SHADOW = "shadow-[-1px_0_0_0_var(--border),-4px_0_6px_-4px_rgb(0_0_0/0.12)]";

  const allRowsSelected = rows.length > 0 && rows.every((r) => selection[r.id]);
  const someRowsSelected = !allRowsSelected && rows.some((r) => selection[r.id]);

  const renderHeader = (header: Header<GridFeatures, T, unknown>, c: number) => {
    const column = header.column;
    const pinStyle = pinnedStyle(column);
    // A header drawn elsewhere: this one only names its cells for a screen reader.
    if (headerHidden) {
      return column.id === SELECT_ID ? (
        <div key={column.id} role="columnheader" aria-colindex={c + 1} aria-label="Select" className="h-px overflow-hidden" />
      ) : (
        <div key={column.id} role="columnheader" aria-colindex={c + 1} aria-label={colById.get(column.id)?.header} aria-sort={sortAria(column.id)} className="h-px overflow-hidden whitespace-nowrap">
          {colById.get(column.id)?.header}
        </div>
      );
    }
    const base = cn(
      "group/h relative flex h-full shrink-0 items-center border-r border-border bg-muted text-xs font-medium text-muted-foreground select-none",
      isLastPinned(column) && "shadow-[1px_0_0_0_var(--border),4px_0_6px_-4px_rgb(0_0_0/0.12)]",
      isFirstPinnedEnd(column) && PIN_END_SHADOW,
    );
    if (column.id === SELECT_ID) {
      return (
        <div key={column.id} role="columnheader" aria-colindex={c + 1} className={cn(base, "justify-center")} style={{ width: column.getSize(), ...pinStyle, zIndex: PINNED_HEADER_Z }}>
          <Checkbox
            aria-label="Select all rows"
            // nothing to select in an empty grid (a host's own select-all still counts): Tab goes past it
            tabIndex={rows.length === 0 && !selectAll ? -1 : undefined}
            checked={selectAll ? selectAll.checked : allRowsSelected ? true : someRowsSelected ? "indeterminate" : false}
            onCheckedChange={(v) => {
              if (selectAll) return selectAll.onChange(v === true);
              const next: Record<string, boolean> = { ...selection };
              for (const r of rows) {
                if (v) next[r.id] = true;
                else delete next[r.id];
              }
              onSelectionChange?.(next);
            }}
          />
        </div>
      );
    }
    const def = colById.get(column.id)!;
    const sort = sortOf(column.id);
    const sortIndex = sorting.length > 1 && sort ? sorting.indexOf(sort) + 1 : null;
    const { sticky: pinned, frozen } = headerPinState(column.getIsPinned());
    const drop = dragOver?.id === column.id ? dragOver : null;
    return (
      <div
        key={column.id}
        role="columnheader"
        aria-label={def.header}
        aria-colindex={c + 1}
        aria-sort={sort ? (sort.desc ? "descending" : "ascending") : def.sortable ? "none" : undefined}
        data-col-header={column.id}
        id={`${gridId}-h-${c}`}
        className={cn(base, focused && rows.length === 0 && !headerHidden && headerAt === c && "outline-2 -outline-offset-2 outline-ring")}
        style={{ width: column.getSize(), ...pinStyle, ...(pinned ? { zIndex: PINNED_HEADER_Z } : {}) }}
        draggable={!pinned && !def.fixed}
        onDragStart={(e) => {
          e.dataTransfer.setData("text/x-grid-column", column.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("text/x-grid-column") || pinned) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          const after = e.clientX > rect.left + rect.width / 2;
          if (drop?.after !== after || !drop) setDragOver({ id: column.id, after });
        }}
        onDragLeave={() => setDragOver((d) => (d?.id === column.id ? null : d))}
        onDrop={(e) => {
          e.preventDefault();
          const src = e.dataTransfer.getData("text/x-grid-column");
          setDragOver(null);
          if (src && src !== column.id) setLayout(moveColumn(layout, src, column.id, drop?.after ?? false));
        }}
      >
        {drop && <span className={cn("pointer-events-none absolute inset-y-0 w-0.5 bg-primary", drop.after ? "right-0" : "left-0")} />}
        <button
          type="button"
          tabIndex={-1}
          data-slot="sort-button"
          // The label may be cut visually; the name always carries the full header and, on a multi-sort, its position.
          aria-label={sortIndex ? `${def.header}, sort ${sortIndex}` : def.header}
          // aria-disabled, not disabled: a disabled button swallows the pointer events its truncated label needs for the tooltip.
          aria-disabled={!def.sortable || !onSortingChange ? true : undefined}
          onClick={(e) => {
            if (def.sortable && onSortingChange) cycleSort(column.id, e.shiftKey);
          }}
          className={cn(
            "flex h-full min-w-0 flex-1 items-center gap-1 px-2 text-left outline-none aria-disabled:cursor-default",
            def.align === "right" && "flex-row-reverse text-right",
            def.sortable && "hover:text-foreground",
            sort && "text-foreground",
          )}
        >
          <TruncatedText focusable={false}>{def.header}</TruncatedText>
          {sort &&
            (sort.desc ? <ArrowDownIcon className="size-3 shrink-0" /> : <ArrowUpIcon className="size-3 shrink-0" />)}
          {sortIndex && <span data-slot="sort-index" aria-hidden className="text-xs tabular-nums">{sortIndex}</span>}
          {frozen && <PinIcon className="size-3 shrink-0 opacity-60" />}
          {columnBadge?.(column.id)}
        </button>
        {!def.fixed && (
        <DropdownMenu open={menuCol === column.id} onOpenChange={(o) => setMenuCol(o ? column.id : null)}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              tabIndex={-1}
              aria-label={`${def.header} column menu`}
              className="mr-1 flex size-5 pointer-coarse:size-8 shrink-0 items-center justify-center rounded-sm opacity-0 pointer-coarse:opacity-100 group-hover/h:opacity-100 hover:bg-background focus-visible:opacity-100 data-[state=open]:opacity-100"
            >
              <MoreHorizontalIcon className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="w-48"
            onCloseAutoFocus={(e) => {
              // "Filter…" was chosen: no focus return to the ⋯ button (the popover would take it for focus leaving and
              // close, the v2 open-then-close bug); the popover opens and takes focus itself.
              if (pendingFilter.current) {
                e.preventDefault();
                menuFromKeyboard.current = false;
                setFilterCol(pendingFilter.current);
                pendingFilter.current = null;
                return;
              }
              // Opened from a cell: give focus back to the grid (not the hidden ⋯ button).
              if (!menuFromKeyboard.current) return;
              menuFromKeyboard.current = false;
              e.preventDefault();
              // asked for by another grid's cell: the focus goes back to that cell's grid
              const back = returnFocus.current;
              returnFocus.current = null;
              if (back?.isConnected) back.focus({ preventScroll: true });
              else focusGrid();
            }}
          >
            {def.sortable && onSortingChange && (
              <>
                <DropdownMenuItem onSelect={() => setSort(column.id, "asc")}>
                  <ArrowUpIcon /> Sort ascending
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setSort(column.id, "desc")}>
                  <ArrowDownIcon /> Sort descending
                </DropdownMenuItem>
                {sort && <DropdownMenuItem onSelect={() => setSort(column.id, null, true)}>Clear sort</DropdownMenuItem>}
                <DropdownMenuSeparator />
              </>
            )}
            {def.filterable && renderColumnFilter && (
              <DropdownMenuItem onSelect={() => (pendingFilter.current = column.id)}>
                <FilterIcon /> Filter…
              </DropdownMenuItem>
            )}
            {def.filterable && !renderColumnFilter && onFilterColumn && (
              <DropdownMenuItem onSelect={() => onFilterColumn(column.id)}>
                <FilterIcon /> Filter by this column
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => setLayout(patchColumn(layout, column.id, { pinned: !frozen }))}>
              {frozen ? <PinOffIcon /> : <PinIcon />} {frozen ? "Unpin" : "Pin left"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => autosize(column.id)}>
              <MoveHorizontalIcon /> Autosize
            </DropdownMenuItem>
            {def.hideable !== false && (
              <DropdownMenuItem onSelect={() => setLayout(patchColumn(layout, column.id, { hidden: true }))}>
                <EyeOffIcon /> Hide column
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        )}
        {renderColumnFilter && filterCol === column.id && (
          <Popover open onOpenChange={(o) => !o && setFilterCol(null)}>
            <PopoverAnchor asChild>
              <span aria-hidden className="pointer-events-none absolute inset-0" />
            </PopoverAnchor>
            <PopoverContent
              align="start"
              className="w-80"
              aria-label={`Filter ${def.header}`}
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                // Closed by a click or focus move elsewhere: that control keeps the focus it just took.
                if (closedOutside.current) {
                  closedOutside.current = false;
                  returnFocus.current = null;
                  return;
                }
                // asked for by another grid's cell (a group's): the focus goes back to that cell's grid, as for the menu
                const back = returnFocus.current;
                returnFocus.current = null;
                if (back?.isConnected) back.focus({ preventScroll: true });
                else focusGrid();
                const applied = filterApplied.current;
                filterApplied.current = false;
                if (applied && back) onFilterApplied?.(column.id);
              }}
              onInteractOutside={(e) => {
                // menus, selects and nested popovers opened from inside the popover live in their own portals
                const el = e.target instanceof Element ? e.target : null;
                if (el?.closest("[data-slot=select-content], [data-slot=popover-content], [data-slot=dropdown-menu-content]")) e.preventDefault();
                else closedOutside.current = true;
              }}
            >
              {renderColumnFilter(column.id, () => {
                filterApplied.current = true;
                setFilterCol(null);
              })}
            </PopoverContent>
          </Popover>
        )}
        {handleEdge.get(column.id) !== "none" && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize ${def.header}`}
          onMouseDown={(e) => e.preventDefault()} // the header is draggable: without this a resize drag starts a column drag
          onPointerDown={(e) => startResize(e, column, handleEdge.get(column.id) === "left" ? "left" : "right")}
          onDoubleClick={def.fixed ? undefined : () => autosize(column.id)}
          onClick={(e) => e.stopPropagation()}
          style={{ zIndex: handleZIndex(pinned) }}
          className={cn(
            "absolute top-0 h-full w-1.5 cursor-col-resize touch-none hover:bg-primary/40",
            { left: "-left-[3px]", right: "-right-[3px]", "right-inside": "right-0" }[handlePlacement(handleEdge.get(column.id) === "left" ? "left" : "right", column.id === visibleColumns.at(-1)?.id)],
          )}
        />
        )}
      </div>
    );
  };

  const renderCell = (cell: Cell<GridFeatures, T, unknown>, row: Row<GridFeatures, T>, r: number, c: number) => {
    const column = cell.column;
    const pinStyle = pinnedStyle(column);
    const isActive = focused && active?.r === r && active?.c === c;
    const base = cn(
      "relative flex h-full shrink-0 items-center border-r border-border bg-inherit",
      isLastPinned(column) && "shadow-[1px_0_0_0_var(--border),4px_0_6px_-4px_rgb(0_0_0/0.12)]",
      isFirstPinnedEnd(column) && PIN_END_SHADOW,
      isActive && "outline-2 -outline-offset-2 outline-primary",
    );
    const id = `${gridId}-${r}-${c}`;
    if (column.id === SELECT_ID) {
      return (
        <div
          key={column.id}
          id={id}
          role="gridcell"
          aria-colindex={c + 1}
          className={cn(base, "justify-center")}
          style={{ width: column.getSize(), ...pinStyle }}
          onClick={(e) => {
            e.stopPropagation();
            setActive({ r, c });
            toggleRow(row);
          }}
        >
          <Checkbox
            aria-label="Select row"
            tabIndex={-1}
            checked={!!selection[row.id]}
            onClick={(e) => e.stopPropagation()}
            onCheckedChange={() => toggleRow(row)}
          />
        </div>
      );
    }
    const def = colById.get(column.id)!;
    const value = def.accessor ? def.accessor(row.original) : undefined;
    const editable = canEdit(def, row.original, !!onCellEdit);
    const isEditing = editing?.rowId === row.id && editing.colId === column.id;
    const cellState = getCellState?.(row.original, column.id);
    const editor = isEditing ? resolveEditor(def, row.original) : null;
    const problem = cellProblem(cellState);
    if (!problem && announced.current.size) announced.current.delete(`${row.id}:${column.id}`);
    return (
      <div
        key={column.id}
        id={id}
        role="gridcell"
        aria-colindex={c + 1}
        aria-readonly={editable ? undefined : true}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-problem` : undefined}
        data-col={column.id}
        data-column={column.id}
        {...cellAttrs?.(row.original, column.id)}
        data-pending={cellState?.pending ? "true" : undefined}
        data-error={cellState?.error}
        data-conflict={cellState?.conflict ? "true" : undefined}
        title={problem}
        className={cn(base, def.className, (cellState?.error || cellState?.conflict) && "shadow-[inset_0_0_0_2px_var(--destructive)]")}
        style={{ width: column.getSize(), ...pinStyle }}
        onClick={(e) => {
          if (isEditing) return;
          setActive({ r, c });
          if (e.metaKey || e.ctrlKey) {
            onRowOpen?.(row.original, { newTab: true });
            return;
          }
          if (!editable && !(e.target as HTMLElement).closest("a,button,input,[role=checkbox]")) {
            onRowOpen?.(row.original, { newTab: false });
          }
        }}
        onAuxClick={(e) => {
          if (e.button === 1) onRowOpen?.(row.original, { newTab: true });
        }}
        onDoubleClick={() => {
          if (editable) startEdit(r, c);
        }}
      >
        <div
          data-cell-content
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden px-2 text-sm whitespace-nowrap",
            def.align === "right" && "justify-end text-right tabular-nums",
            def.align === "center" && "justify-center",
            editable && "cursor-cell",
            (problem || cellState?.pending) && "pr-6",
          )}
        >
          {def.cell ? def.cell({ row: row.original, value, rowIndex: r }) : <span className="truncate">{defaultText(value)}</span>}
        </div>
        {problem && (
          <>
            <AlertCircleIcon aria-hidden className="pointer-events-none absolute right-1 size-3.5 text-destructive" />
            <span id={`${id}-problem`} className="sr-only">{problem}</span>
            <ProblemAnnouncer id={`${row.id}:${column.id}`} text={`${typeof def.header === "string" ? def.header : "Cell"}: ${problem}`} onAnnounce={announceProblem} />
          </>
        )}
        {cellState?.pending && <Loader2Icon aria-label="Saving" className="pointer-events-none absolute right-1 size-3 animate-spin text-muted-foreground" />}
        {isEditing && editor && (
          <CellEditor
            editor={editor}
            value={(def.editValue ?? def.accessor)?.(row.original)}
            initialText={editing?.initialText}
            label={typeof def.header === "string" ? def.header : undefined}
            onCommit={(v, dir) => commitEdit(row, column.id, v, dir)}
            onCancel={() => {
              setEditing(null);
              focusGrid();
            }}
          />
        )}
      </div>
    );
  };

  const headerGroup = table.getHeaderGroups()[0];
  const showSkeleton = loading && rows.length === 0;
  const showEmpty = !loading && rows.length === 0;

  const hiddenCount = lowIds.length;
  return (
    <>
    {hiddenCount > 0 && (
      <div data-slot="grid-columns-notice" className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-1 text-xs text-muted-foreground">
        <span role="status">{showAllColumns ? `Showing ${hiddenCount} extra column${hiddenCount === 1 ? "" : "s"}.` : `${hiddenCount} less important column${hiddenCount === 1 ? "" : "s"} hidden to fit.`}</span>
        <Button type="button" variant="link" size="sm" className="h-6 px-1 text-xs" data-testid="grid-show-columns" aria-label={showAllColumns ? `Hide the ${hiddenCount} extra column${hiddenCount === 1 ? "" : "s"} again` : `Show ${hiddenCount} hidden column${hiddenCount === 1 ? "" : "s"}`} onClick={() => setShowAllColumns((v) => !v)}>
          {showAllColumns ? "Hide them" : `Show ${hiddenCount} more`}
        </Button>
      </div>
    )}
    <div
      ref={scrollRef}
      role="grid"
      aria-label={props["aria-label"]}
      aria-rowcount={totalCount === undefined ? rows.length + 1 : totalCount < 0 ? -1 : totalCount + 1}
      aria-colcount={visibleColumns.length}
      aria-multiselectable={selectable || undefined}
      aria-activedescendant={focused ? (active ? `${gridId}-${active.r}-${active.c}` : rows.length === 0 && !headerHidden ? headerAt === undefined ? undefined : `${gridId}-h-${headerAt}` : undefined) : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.target === scrollRef.current) setFocused(true);
      }}
      onBlur={(e) => {
        if (!scrollRef.current?.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
      data-slot="data-grid"
      className={cn("relative min-h-0 flex-1 overflow-auto bg-background outline-none", className)}
    >
      <div style={{ width: totalWidth, minWidth: "100%" }} className="relative">
        {/* Sideways-scroll cue: a zero-height sticky box the size of the viewport, with a fade at each edge that has more columns. */}
        {viewport && (edges.left || edges.right) && (
          <div aria-hidden data-slot="grid-scroll-cue" className="pointer-events-none sticky top-0 left-0 z-30 h-0" style={{ width: viewport.w }}>
            {edges.left && <div className="absolute top-0 left-0 w-2.5" style={{ height: viewport.h, background: "linear-gradient(to right, var(--scroll-shadow), transparent)" }} />}
            {edges.right && <div className="absolute top-0 right-0 w-2.5" style={{ height: viewport.h, background: "linear-gradient(to left, var(--scroll-shadow), transparent)" }} />}
          </div>
        )}
        <div
          role="row"
          aria-rowindex={1}
          className={headerHidden ? "sr-only" : "sticky top-0 z-20 flex border-b border-border bg-muted"}
          style={headerHidden ? undefined : { height: rowHeight, width: totalWidth, minWidth: "100%" }}
        >
          {headerGroup?.headers.map((h, c) => renderHeader(h, c))}
          {!headerHidden && <div className="flex-1 bg-muted" />}
        </div>

        {showSkeleton && (
          <div>
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="flex border-b border-border" style={{ height: rowHeight }}>
                {visibleColumns.map((col) => (
                  <div key={col.id} className="flex shrink-0 items-center border-r border-border px-2" style={{ width: col.getSize() }}>
                    <Skeleton className={cn("h-3", col.id === SELECT_ID ? "mx-auto w-3.5" : "w-3/4")} />
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}

        {showEmpty && (
          <div className="sticky left-0 flex w-full max-w-[100vw] justify-center" style={{ width: viewportWidth }}>
            {emptyState ?? <p className="py-16 text-sm text-muted-foreground">No rows</p>}
          </div>
        )}

        {rows.length > 0 && (
          <div role="rowgroup" style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualRows.map((v) => {
              const row = rows[v.index];
              const selected = !!selection[row.id];
              return (
                <div
                  key={row.id}
                  role="row"
                  aria-label={rowLabel?.(row.original)}
                  aria-rowindex={v.index + 2}
                  aria-selected={selectable ? selected : undefined}
                  data-row-id={row.id}
                  className={cn(
                    "group/row absolute left-0 flex border-b border-border",
                    // a row is its own stacking context (transform): the row being edited must paint over the next
                    // row, or an editor's message under the cell ("Not a number") is hidden behind it
                    editing?.rowId === row.id && "z-10",
                    selected ? "bg-accent" : "bg-background hover:bg-muted",
                    rowClassName?.(row.original),
                  )}
                  style={{ transform: `translateY(${v.start}px)`, height: rowHeight, width: totalWidth, minWidth: "100%" }}
                >
                  {row.getVisibleCells().map((cell, c) => renderCell(cell, row, v.index, c))}
                  <div className="flex-1" />
                </div>
              );
            })}
          </div>
        )}

        {loadingMore && (
          <div style={{ height: rowHeight }} className="sticky left-0 flex items-center px-3 text-xs text-muted-foreground">Loading more…</div>
        )}
      </div>
    </div>
    <span role="status" aria-live="polite" className="sr-only">{problemNote.text}{problemNote.flip ? "\u00A0" : ""}</span>
    </>
  );
}
