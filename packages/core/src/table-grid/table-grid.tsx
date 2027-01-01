"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { DownloadIcon, LockIcon, PlusIcon } from "lucide-react";
import {
  COLUMN_TYPES,
  FILTER_OPS,
  opsRowLink,
  type ColumnDTO,
  type ColumnType,
  type EffectiveAccess,
  type FilterClause,
  isFilterGroup,
  type RowDTO,
  uuidv7,
} from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@wb/ui/components/tooltip";
import type { CellError } from "./cell-save";
import { DataGrid, DataGridColumnsPopover } from "@wb/ui/blocks/data-grid";
import type { DataGridColumn, GridLayout } from "@wb/ui/blocks/data-grid";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { usePlatform } from "../platform/react";
import { hasAnyValue, draftRowOf, toCreateValues, changedKeys } from "./draft";
import { useCreateRow } from "./use-create-row";
import { CellEnvProvider, cellRenderer, rawValue, type CellEnv } from "./cells";
import { fromGridLayout, toGridLayout } from "./layout";
import { setColumnClause } from "./clauses";
import { applyGridSorting, SORT_LIMIT_HINT, sortsToGrid } from "./sorts";
import { FilterBuilder } from "./filter-builder";
import { FilterChips } from "./filter-chips";
import { FilterPopover } from "./filter-popover";
import { effectiveState, removedNotice, sortableType } from "./effective";
import type { TableViewState } from "./state";
import { saveUserState } from "./user-state-saver";
import { conflictText } from "./details";
import { useDialogFocus } from "./dialog-focus";
import { editorFor, isEditableType } from "./editors";
import { cellEditable, lockedByState } from "./editable";
import { cellKey, useCellSave } from "./use-cell-save";
import { splitCellKey } from "./cell-entries";
import { tk } from "./keys";
import { BulkBar, isBulkEditable } from "./bulk-bar";
import { ExportButton, GroupByMenu, SearchBox, SortMenu, useExport } from "./toolbar";
import { Toolbar } from "@wb/ui/blocks/toolbar";
import { liveColumns, shownColumns, toolbarHidden } from "./list-chrome";
import { groupedTotal } from "./group";
import { rowCountLabel } from "./row-count";
import { GroupView, type GroupGridProps } from "./group-view";
import { groupableType } from "./group";
import { rowsParams, useMemberNames, useMembers, useMyAccess, useGroupCounts, useRefreshRows, useRows, useRowsTotal, useTableMeta, useUserState } from "./use-table-query";
import { rowSubsetLabel } from "./waiting";
import { useWaiting } from "./waiting-context";
import { ActionCell } from "./action-cell";
import { ACTION_COLUMN_ID, ACTION_COLUMN_MIN_WIDTH, ACTION_COLUMN_WIDTH, actionColumnPlacement, clampActionWidth } from "./action-column";
import { browserStore, readActionWidth, writeActionWidth } from "./action-width";
import { heldBack, type PendingCells } from "./changes";
import { useTableChanges } from "./use-table-changes";

/** Layout changes are saved to the caller's user state this long after the last change. */
export const LAYOUT_SAVE_DELAY_MS = 500;

/** Audit system columns start hidden until the user turns them on. */
const HIDDEN_BY_DEFAULT: readonly ColumnType[] = ["created_at", "updated_at", "created_by", "updated_by"];

const RIGHT_ALIGNED: readonly ColumnType[] = ["number", "currency", "auto_number"];
/** The Action column's end pin and a stable "may start nothing" list (until the table access has loaded). */
const PIN_ACTION = [ACTION_COLUMN_ID];
const NO_START: readonly string[] = [];

/** How a state change enters the browser history (default `push`; typing uses `replace`). */
export interface StateChangeOptions {
  history: "push" | "replace";
}

export interface TableGridProps {
  tableId: string;
  state: TableViewState;
  onStateChange(next: TableViewState, o?: StateChangeOptions): void;
  /** No editing at all (a shared, view-only surface). */
  readOnly?: boolean;
  /** "View as": render with this access instead of the caller's own. */
  accessOverride?: EffectiveAccess;
  /** "View as": rows and facets are fetched for this subject (`role:<key>` | `user:<id>`). */
  viewAs?: string;
  /** A row was clicked (or Enter on it). Ops navigates to the record page; the builder's Data tab opens a drawer. */
  onOpenRow?: (rowId: string) => void;
  /** Where a row lives, for link cells and ctrl-click; default is the ops record page (`opsRowLink`). */
  rowHref?: (tableId: string, rowId: string) => string;
  /** Shows an "Add via form" button next to "New row" (ops opens its drawer). Absent: no such button. */
  onNewRowInForm?: () => void;
  /** The ID cell is a link to the record (ops; default off: the builder's data tab opens a row in its own panel). */
  idLinks?: boolean;
  /**
   * Wraps or adds to the content of a body cell (the builder's Explain action on calculated cells and its rule-issue
   * marker). Called for saved rows only, never for the unsaved draft row. Absent: cells render as they are.
   */
  decorateCell?: (row: RowDTO, column: ColumnDTO, content: React.ReactNode) => React.ReactNode;
  /**
   * Show only these rows (ops "Waiting on me"). It rides on the data requests only (rows, group counts, export): it is
   * never part of `state`, so it is not saved into a view or the caller's state. `subsetChip` is the removable chip shown
   * in the filter bar; the row count then reads "2 of 4 rows" (the 4 = what the other filters and search match).
   */
  rowIds?: readonly string[];
  subsetChip?: React.ReactNode;
}

/** An unsaved row at the top of the grid (the inline "New row"). */
interface Draft {
  id: string;
  values: Record<string, unknown>;
  /** Column key → message, from the last failed create (kept while the user fixes them). */
  errors: Record<string, string>;
  /** The column last committed, which shows the spinner while the create runs. */
  lastKey: string | null;
  /** A form-level message from the last failed create (shown in the toolbar). */
  message: string | null;
  /** Errors for columns with no cell here, shown on `orphanKey`'s cell until the next create attempt (editing that cell keeps them). */
  orphans: string[];
  orphanKey: string | null;
}


/**
 * The virtualized spreadsheet grid of one table: typed read-only cells, server-side sort, keyset infinite scroll (100
 * per page) and the caller's own column layout (order, width, hidden, frozen), saved to their user state. Columns the
 * caller cannot see are absent; `read` columns carry a lock. Editors, filters and the rest build on this in later tasks.
 */
export function TableGrid(props: TableGridProps) {
  // Everything below (layout edits, the pending save, caches keyed by table) belongs to one table: a new table remounts.
  return <TableGridInner key={props.tableId} {...props} />;
}

function TableGridInner({ tableId, state: ownState, onStateChange: onOwnStateChange, readOnly = false, accessOverride, viewAs, onOpenRow, rowHref, onNewRowInForm, idLinks = false, decorateCell, rowIds, subsetChip }: TableGridProps) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const waiting = useWaiting();
  const meta = useTableMeta(tableId);
  const myAccess = useMyAccess(tableId);
  const userState = useUserState(tableId);
  const memberList = useMembers(meta.data?.workspaceId);
  const memberNames = useMemberNames(meta.data?.workspaceId);
  const cellSave = useCellSave(tableId);
  const { beginEdit, endEdit } = cellSave;
  const createRow = useCreateRow(tableId);
  const [draft, setDraftState] = React.useState<Draft | null>(null);
  // The latest draft, readable synchronously (an outside click finishes the draft the user just typed into)
  const draftRef = React.useRef<Draft | null>(null);
  const setDraft = React.useCallback((next: Draft | null | ((d: Draft | null) => Draft | null)) => {
    const value = typeof next === "function" ? next(draftRef.current) : next;
    draftRef.current = value;
    setDraftState(value);
  }, []);
  const [selection, setSelection] = React.useState<Record<string, boolean>>({});
  const [created, setCreated] = React.useState<{ id: string; displayId: string } | null>(null);
  const wrapRef = React.useRef<HTMLDivElement>(null);

  // "View as": the preview's filters, sort, search and grouping are local. They never reach the URL or the admin's saved
  // state (which would drop the admin's own clauses on columns the subject cannot see) and end with the preview.
  const previewing = !!accessOverride;
  const [previewState, setPreviewState] = React.useState<TableViewState>(ownState);
  const state = previewing ? previewState : ownState;
  const onStateChange = React.useCallback(
    (next: TableViewState, o?: StateChangeOptions) => (previewing ? setPreviewState(next) : onOwnStateChange(next, o)),
    [previewing, onOwnStateChange],
  );
  const access = accessOverride ?? myAccess.data;
  const allColumns = React.useMemo(() => liveColumns(meta.data?.columns ?? []), [meta.data]);
  const visibleColumns = React.useMemo(() => shownColumns(allColumns, access), [allColumns, access]);

  // A URL or saved state naming a column the viewer cannot use is pruned before it reaches the server.
  const pruned = React.useMemo(() => (access ? effectiveState(state, allColumns, access) : null), [state, allColumns, access]);
  const effective = pruned ? pruned.state : state;
  // what the data requests carry: the view state plus the row subset (never written back to the state)
  const query = React.useMemo(() => (rowIds ? { ...effective, rowIds } : effective), [effective, rowIds]);
  const [noticeDismissed, setNoticeDismissed] = React.useState(false);
  const [sortHint, setSortHint] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!sortHint) return;
    const t = setTimeout(() => setSortHint(null), 4000);
    return () => clearTimeout(t);
  }, [sortHint]);
  const previewNotice = previewing && pruned && !noticeDismissed ? removedNotice(pruned) : null;
  const ready = !!meta.data && !!access && !userState.isPending;
  // The grouped column: a saved grouping on a column that is gone, hidden (pruned above) or no longer groupable is a plain grid.
  const groupCol = React.useMemo(
    () => (effective.groupBy ? visibleColumns.find((c) => c.key === effective.groupBy && groupableType(c.type)) : undefined),
    [effective.groupBy, visibleColumns],
  );
  const grouped = !!groupCol;
  // A draft row is not shown in group mode: it must not come back stale when the grouping changes or goes
  const groupKey = groupCol?.key ?? null;
  const lastGroupKey = React.useRef(groupKey);
  React.useEffect(() => {
    if (lastGroupKey.current === groupKey) return;
    lastGroupKey.current = groupKey;
    setDraft(null);
  }, [groupKey, setDraft]);
  // Grouped, the flat list is not shown: each expanded group loads its own rows
  const rows = useRows(tableId, query, { enabled: ready && !grouped, viewAs });
  const loaded = React.useMemo(() => rows.data?.pages.flatMap((p) => p.rows) ?? [], [rows.data]);
  const data = React.useMemo(() => (draft ? [draftRowOf(draft.id, draft.values), ...loaded] : loaded), [draft, loaded]);
  const total = rows.data?.pages[0]?.total;
  // Grouped, the total is the sum of the groups' counts: the same request GroupView makes (one cache entry), nothing while it loads or failed
  const groupCounts = useGroupCounts(tableId, groupCol?.id ?? "", query, { enabled: ready && grouped, viewAs });
  const groupedCount = grouped && groupCounts.data ? groupedTotal(groupCounts.data.values, groupCounts.data.partial) : null;
  // With a row subset the count reads "2 of 4 rows": the 4 is what the other filters and the search match (one extra row request)
  const outOf = useRowsTotal(tableId, effective, { enabled: ready && !!rowIds, viewAs });
  const shown = grouped ? groupedCount?.total : total;
  const rowCount = rowIds
    ? rowSubsetLabel(shown, outOf.data && !outOf.data.estimate ? outOf.data.total : undefined)
    : grouped ? (groupedCount ? rowCountLabel(groupedCount.total, groupedCount.estimate) : null) : rowCountLabel(total, rows.data?.pages[0]?.totalIsEstimate);
  const loadedRef = React.useRef(loaded);
  loadedRef.current = loaded;

  // ---- Realtime: a change refetches the loaded pages; cells being saved or edited keep the local value ----
  const editingRef = React.useRef<{ rowId: string; columnId: string } | null>(null);
  const entriesRef = React.useRef(cellSave.entries);
  entriesRef.current = cellSave.entries;
  const pendingCells = React.useCallback((): PendingCells => {
    const out: PendingCells = new Map();
    const add = (rowId: string, columnKey: string) => out.set(rowId, (out.get(rowId) ?? new Set()).add(columnKey));
    for (const key of entriesRef.current.keys()) add(...splitCellKey(key));
    if (editingRef.current) add(editingRef.current.rowId, editingRef.current.columnId);
    return out;
  }, []);
  const refreshFlat = useRefreshRows(tableId, query, { pending: pendingCells, viewAs });
  const refreshRows = React.useCallback(async () => {
    if (grouped) {
      // Grouped: each group fetches its own narrowed rows, so everything under the table's rows and group counts is refetched
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: tk.rows(tableId) }),
        queryClient.invalidateQueries({ queryKey: ["table", tableId, "groups"] }),
      ]);
      return;
    }
    await refreshFlat();
  }, [grouped, queryClient, tableId, refreshFlat]);
  // Rows whose refetch was held back by a pending cell: refetched again once that cell settles
  const heldRows = React.useRef(new Set<string>());
  const refreshSettled = React.useCallback(() => {
    if (!heldRows.current.size) return;
    const stillHeld = heldBack(heldRows.current, pendingCells());
    if (stillHeld.length === heldRows.current.size) return;
    heldRows.current = new Set(stillHeld);
    refreshRows().catch(() => undefined);
  }, [pendingCells, refreshRows]);
  const setEditing = React.useCallback(
    (cell: { rowId: string; columnId: string } | null) => {
      const previous = editingRef.current;
      editingRef.current = cell;
      if (previous && (!cell || cell.rowId !== previous.rowId || cell.columnId !== previous.columnId)) endEdit(previous.rowId, previous.columnId);
      if (cell) beginEdit(cell.rowId, cell.columnId, loadedRef.current.find((r) => r.id === cell.rowId)?.version);
      if (!cell) refreshSettled();
    },
    [refreshSettled, beginEdit, endEdit],
  );
  const onRowsChanged = React.useCallback(
    (rowIds: string[]) => {
      const pending = pendingCells();
      // An empty list means "anything may have changed": every row with a pending cell is held back
      for (const id of heldBack(rowIds.length ? rowIds : pending.keys(), pending)) heldRows.current.add(id);
      refreshRows().catch(() => undefined); // a failed refresh is retried by the next change or focus
    },
    [pendingCells, refreshRows],
  );
  useTableChanges(ready ? meta.data?.workspaceId : undefined, tableId, onRowsChanged);
  React.useEffect(refreshSettled, [cellSave.entries, refreshSettled]);

  // ---- Column layout: the saved one, else the defaults; local edits are saved after a short pause ----
  const savable = userState.isSuccess; // a failed or pending GET must not lead to a PUT that overwrites the saved state
  const [localLayout, setLocalLayout] = React.useState<GridLayout | null>(null);
  const defaultLayout = React.useMemo<GridLayout>(() => {
    const saved = userState.data?.columns ?? [];
    const layout = toGridLayout(saved, visibleColumns);
    if (saved.length > 0) return layout;
    const audit = new Set(visibleColumns.filter((c) => HIDDEN_BY_DEFAULT.includes(c.type)).map((c) => c.key));
    return layout.map((g) => (audit.has(g.id) ? { ...g, hidden: true } : g));
  }, [userState.data, visibleColumns]);
  const layout = localLayout ?? defaultLayout;

  const latest = React.useRef({ state: effective, allColumns, visibleColumns, saved: userState.data });
  React.useEffect(() => {
    latest.current = { state: effective, allColumns, visibleColumns, saved: userState.data };
  });
  const pending = React.useRef<GridLayout | null>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = React.useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const next = pending.current;
    pending.current = null;
    if (!next) return;
    const { allColumns: all, visibleColumns: visible, saved } = latest.current;
    // Entries for columns this viewer cannot see stay as they were saved.
    const shown = new Set(visible.map((c) => c.key));
    const mine = fromGridLayout(next, all);
    const kept = (saved?.columns ?? []).filter((c) => !shown.has(c.key) && all.some((a) => a.key === c.key));
    const columns = [...mine, ...kept.map((c, i) => ({ ...c, position: mine.length + i }))];
    // Only `columns` changes: the queue builds the full PUT from the last saved state (never from the URL's state, which
    // may be a shared link the user has not chosen to keep), one save at a time, and retries once without a stale view.
    saveUserState(queryClient, platform, tableId, { columns });
  }, [platform, queryClient, tableId]);

  React.useEffect(() => () => flush(), [flush]);

  const onLayoutChange = React.useCallback(
    (next: GridLayout) => {
      // Before the saved layout has loaded a change would start from the defaults and later replace the saved one.
      if (userState.isPending) return;
      setLocalLayout(next);
      if (!savable || previewing) return; // a preview never writes the admin's saved layout
      pending.current = next;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, LAYOUT_SAVE_DELAY_MS);
    },
    [flush, savable, previewing, userState.isPending],
  );

  // ---- Cells ----
  const workspaceId = meta.data?.workspaceId ?? "";
  const href = React.useCallback(
    (t: string, r: string) => (rowHref ? rowHref(t, r) : opsRowLink(workspaceId, t, r)),
    [rowHref, workspaceId],
  );
  const env = React.useMemo<CellEnv>(() => ({ members: memberNames, rowHref: href, tableId, readOnly, idLinks }), [memberNames, href, tableId, readOnly, idLinks]);
  const { fetchNextPage } = rows;
  const loadMore = React.useCallback(() => void fetchNextPage(), [fetchNextPage]);
  const byKey = React.useMemo(() => new Map(visibleColumns.map((c) => [c.key, c])), [visibleColumns]);

  const entries = cellSave.entries;
  const canEditTable = !readOnly && !!access?.actions.includes("edit");
  const canCreate = !readOnly && !!access?.actions.includes("create");
  /** A column a person may type into (on a saved row when they can edit, on the draft when they can create). */
  const editableCol = React.useCallback(
    (col: ColumnDTO) => (canEditTable || canCreate) && isEditableType(col) && access?.columns[col.key] === "edit",
    [canEditTable, canCreate, access],
  );
  const isDraftRow = React.useCallback((row: RowDTO) => draft !== null && row.id === draft.id, [draft]);
  const creating = createRow.pending;
  const canArchive = !readOnly && !!access?.actions.includes("delete");
  const bulkable = canEditTable || canArchive;
  // Export is the caller's own right (`t:export`), never a preview: "view as" does not offer it.
  const canExport = !accessOverride && !!access?.actions.includes("export");
  /** Bulk edit offers only the columns the caller may edit (access-pruned), never a file column. */
  const bulkColumns = React.useMemo(
    () => (canEditTable ? visibleColumns.filter((c) => isEditableType(c) && isBulkEditable(c) && access?.columns[c.key] === "edit") : []),
    [canEditTable, visibleColumns, access],
  );
  const exportParams = React.useMemo(() => {
    const { limit: _limit, ...rest } = rowsParams(query);
    return rest;
  }, [query]);
  const exporter = useExport({ tableId, tableName: meta.data?.name, params: exportParams });
  // A selection belongs to the rows it was made on: another filter, sort or search starts with none selected.
  const queryKey = JSON.stringify([rowsParams(query), groupCol?.key ?? null]);
  const lastKey = React.useRef(queryKey);
  React.useEffect(() => {
    if (lastKey.current === queryKey) return; // not on mount
    lastKey.current = queryKey;
    setSelection({});
  }, [queryKey]);
  // Grouped, the rows on screen are those of the open groups (kept here as each group loads or closes)
  const [groupRows, setGroupRows] = React.useState<ReadonlyMap<string, RowDTO[]>>(new Map());
  const onGroupRows = React.useCallback((key: string, rowsOfGroup: RowDTO[] | null) => {
    setGroupRows((cur) => {
      if (rowsOfGroup === null ? !cur.has(key) : cur.get(key) === rowsOfGroup) return cur;
      const next = new Map(cur);
      if (rowsOfGroup === null) next.delete(key);
      else next.set(key, rowsOfGroup);
      return next;
    });
    // a closed group's rows are no longer on screen, so they leave the selection: a bulk action never changes a row nobody can see
    if (rowsOfGroup === null) {
      const gone = new Set((groupRowsRef.current.get(key) ?? []).map((r) => r.id));
      if (gone.size) setSelection((sel) => (Object.keys(sel).some((id) => gone.has(id)) ? Object.fromEntries(Object.entries(sel).filter(([id]) => !gone.has(id))) : sel));
    }
  }, []);
  const groupRowsRef = React.useRef(groupRows);
  groupRowsRef.current = groupRows;
  const onScreen = React.useMemo(() => (grouped ? [...groupRows.values()].flat() : loaded), [grouped, groupRows, loaded]);
  const loadedIds = React.useMemo(() => new Set(onScreen.map((r) => r.id)), [onScreen]);
  const selectedIds = React.useMemo(() => onScreen.filter((r) => selection[r.id]).map((r) => r.id), [onScreen, selection]);
  const versionOf = React.useCallback((id: string) => onScreen.find((r) => r.id === id)?.version, [onScreen]);
  const labelOf = React.useCallback((id: string) => onScreen.find((r) => r.id === id)?.displayId, [onScreen]);
  const editorEnv = React.useMemo(() => ({ tableId, members: memberList.data }), [tableId, memberList.data]);

  const gridColumns = React.useMemo<DataGridColumn<RowDTO>[]>(
    () =>
      visibleColumns.map((col) => {
        const render = cellRenderer(col);
        const editable = editableCol(col);
        // A save in flight or failed shows what was typed, not the server's value.
        const shown = (row: RowDTO) => {
          const entry = entries.get(cellKey(row.id, col.key));
          return entry ? entry.value : rawValue(col, row);
        };
        return {
          id: col.key,
          header: col.label,
          accessor: shown,
          cell: ({ row, value }) => {
            const content = decorateCell && !isDraftRow(row) ? decorateCell(row, col, render({ row, value })) : render({ row, value });
            // a column the reader could edit, locked by this row's state: say so instead of opening an editor a save would refuse
            if (!editable || isDraftRow(row) || !lockedByState(row, col.key)) return content;
            return (
              <span className="flex min-w-0 items-center gap-1">
                <span className="min-w-0 truncate">{content}</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <LockIcon role="img" className="size-3 shrink-0 opacity-50" aria-label="Locked in the current state" />
                  </TooltipTrigger>
                  <TooltipContent>Locked in the current state</TooltipContent>
                </Tooltip>
              </span>
            );
          },
          // an ID column needs about 6 characters, not the 160px default (the right-aligned value left a wide empty gap)
          width: col.width ?? (col.type === "auto_number" ? 112 : undefined),
          align: RIGHT_ALIGNED.includes(col.type) ? "right" : undefined,
          sortable: sortableType(col.type),
          filterable: FILTER_OPS[col.type].length > 0,
          editable: editable ? (row: RowDTO) => cellEditable(row, col.key, { draft: isDraftRow(row), canCreate, creating, canEditTable }) : undefined,
          editor: editable ? (row: RowDTO) => editorFor(col, row, editorEnv) : undefined,
        };
      }),
    [visibleColumns, entries, editableCol, editorEnv, isDraftRow, canCreate, canEditTable, creating, decorateCell],
  );

  // The Action column of the ops table page: what the reader can do on a row, the last column (pinned at the right edge while "Waiting on me" is on). Not a data column: it is
  // added to what the grid draws only (never to the popover, the layout, a view or an export), and the grid never reports it in the layout.
  const workflows = meta.data?.workflows;
  const placement = actionColumnPlacement({ waiting: !!waiting, readOnly, boundWorkflows: workflows?.length ?? 0, waitingFilterOn: !!waiting?.filterOn });
  const showActions = placement !== "none";
  // The person's own width for the column, per table, in their browser (never in the layout, a view, the chooser or an export). Read after mount so the server and first client paint agree.
  const [actionWidth, setActionWidth] = React.useState<number>(ACTION_COLUMN_WIDTH);
  React.useEffect(() => {
    setActionWidth(readActionWidth(browserStore(), tableId) ?? ACTION_COLUMN_WIDTH);
  }, [tableId]);
  const resizeAction = React.useCallback(
    (width: number) => {
      const w = clampActionWidth(width);
      setActionWidth(w);
      writeActionWidth(browserStore(), tableId, w);
    },
    [tableId],
  );
  const statusColumns = React.useMemo(() => {
    const at = (key: string) => layout.findIndex((l) => l.id === key);
    return visibleColumns.filter((c) => c.type === "status").sort((a, b) => at(a.key) - at(b.key));
  }, [visibleColumns, layout]);
  const startable = access?.startable;
  const drawnColumns = React.useMemo<DataGridColumn<RowDTO>[]>(
    () =>
      showActions && workflows
        ? [
            ...gridColumns,
            {
              id: ACTION_COLUMN_ID,
              header: "Action",
              fixed: true,
              resizable: true,
              onResize: resizeAction,
              width: actionWidth,
              minWidth: ACTION_COLUMN_MIN_WIDTH,
              accessor: () => null,
              cell: ({ row }) => (isDraftRow(row) ? null : <ActionCell tableId={tableId} row={row} statusColumns={statusColumns} workflows={workflows} startable={startable ?? NO_START} />),
            },
          ]
        : gridColumns,
    [gridColumns, showActions, workflows, statusColumns, startable, tableId, isDraftRow, actionWidth, resizeAction],
  );

  const columnBadge = React.useCallback(
    (id: string) => {
      const col: ColumnDTO | undefined = byKey.get(id);
      if (col?.type === "code_sequence") return <LockIcon className="size-3 shrink-0 opacity-60" aria-label="Generated code, read-only" />;
      if (!col || col.isSystem || col.type === "status" || access?.columns[id] !== "read") return null;
      return <LockIcon className="size-3 shrink-0 opacity-60" aria-label="Read-only column" />;
    },
    [byKey, access],
  );

  /** The header menu's "Filter…": a popover over the column's clause; Apply and Clear write to the view state (the URL). */
  const renderColumnFilter = React.useCallback(
    (columnKey: string, close: () => void) => {
      const col = byKey.get(columnKey);
      if (!col) return null;
      return (
        <FilterPopover
          tableId={tableId}
          column={col}
          clause={effective.filters.find((c): c is FilterClause => !isFilterGroup(c) && c.column === columnKey)}
          filters={effective.filters}
          search={effective.search}
          viewAs={viewAs}
          onApply={(clause) => {
            onStateChange({ ...effective, filters: setColumnClause(effective.filters, columnKey, clause) });
            close();
          }}
          onClose={close}
        />
      );
    },
    [byKey, tableId, effective, onStateChange, viewAs],
  );

  /** Chips and the builder replace the whole list (the header popover edits one clause of it). */
  const setFilters = React.useCallback((filters: TableViewState["filters"], o?: StateChangeOptions) => onStateChange({ ...effective, filters }, o), [effective, onStateChange]);

  const cellAttrs = React.useCallback(
    (row: RowDTO, id: string) => {
      const col = byKey.get(id);
      const entry = entries.get(cellKey(row.id, id));
      return { "data-value": JSON.stringify(entry ? entry.value : col ? rawValue(col, row) : null) ?? "null" };
    },
    [byKey, entries],
  );

  const getCellState = React.useCallback(
    (row: RowDTO, id: string) => {
      if (draft && row.id === draft.id) {
        const error = [draft.errors[id], id === draft.orphanKey ? draft.orphans.join("; ") : ""].filter(Boolean).join("; ") || undefined;
        const pending = creating && draft.lastKey === id;
        return error || pending ? { error, pending } : null;
      }
      const entry = entries.get(cellKey(row.id, id));
      if (!entry) return null;
      return { pending: entry.pending, conflict: entry.error?.kind === "conflict", error: entry.error && entry.error.kind !== "conflict" ? entry.error.message : undefined };
    },
    [entries, draft, creating],
  );

  // The first cell waiting on a decision about a version conflict.
  const conflict = React.useMemo(() => {
    for (const [key, entry] of entries) {
      if (entry.error?.kind !== "conflict") continue;
      const [rowId, columnKey] = key.split("\u0000") as [string, string];
      const col = byKey.get(columnKey);
      if (col) return { rowId, col, error: entry.error as CellError, mine: entry.value };
    }
    return null;
  }, [entries, byKey]);
  // Escape = "Reload cell", the choice that discards nothing on the server
  const conflictRef = useDialogFocus<HTMLDivElement>(conflict !== null, () => {
    if (conflict) cellSave.resolveConflict(conflict.rowId, conflict.col, "reload");
  });

  const shownKeys = React.useMemo(() => {
    const hidden = new Set(layout.filter((l) => l.hidden).map((l) => l.id));
    return new Set(visibleColumns.filter((c) => !hidden.has(c.key)).map((c) => c.key));
  }, [layout, visibleColumns]);

  /**
   * Sends the draft. A row is created only when the user finishes it (Enter or a pick, or a click away from the row),
   * never on the first cell, so Discard really undoes it. Errors stay on the draft cells; an error for a column that has
   * no cell here (hidden by permission or by the user's layout) is shown on `hint`, the cell that was last committed.
   */
  const finishDraft = async (hint: string | null) => {
    const d = draftRef.current;
    if (!d || createRow.pending) return;
    const sendable = visibleColumns.filter(editableCol);
    if (!hasAnyValue(sendable, d.values)) return;
    const outcome = await createRow.create(d.id, toCreateValues(sendable, d.values));
    if (!outcome) return;
    if (outcome.row) {
      // a value committed on the draft while the create was in flight is saved onto the new row (never dropped)
      const late = draftRef.current && draftRef.current.id === d.id ? draftRef.current : null;
      setDraft(null);
      setCreated({ id: outcome.row.id, displayId: outcome.row.displayId });
      if (late) for (const k of changedKeys(d.values, late.values)) {
        const col = byKey.get(k);
        if (col && editableCol(col)) cellSave.save(outcome.row, col, late.values[k]);
      }
      return;
    }
    const target = [hint, d.lastKey, sendable.find((c) => shownKeys.has(c.key))?.key].find((k): k is string => !!k && shownKeys.has(k)) ?? null;
    const failed: Record<string, string> = {};
    const orphans: string[] = [];
    for (const [k, m] of Object.entries(outcome.errors.fields)) {
      if (shownKeys.has(k)) failed[k] = m;
      else orphans.push(`${k}: ${m}`);
    }
    // no cell to show them on: they go to the toolbar with the form-level message
    const message = [outcome.errors.message, ...(target ? [] : orphans)].filter(Boolean).join("; ") || null;
    setDraft((cur) => (cur && cur.id === d.id ? { ...cur, errors: failed, message, orphans: target ? orphans : [], orphanKey: target } : cur));
  };
  const finishDraftRef = React.useRef(finishDraft);
  React.useEffect(() => {
    finishDraftRef.current = finishDraft;
  });

  /** A value was committed on the draft: keep it; Enter or a pick (move "down") finishes the row. */
  const editDraft = (col: ColumnDTO, value: unknown, move?: "down" | "right" | "left") => {
    const d = draftRef.current;
    if (!d) return;
    const errors = { ...d.errors };
    delete errors[col.key]; // only this cell's own error; an orphan error shown on it stays until the next create
    setDraft({ ...d, values: { ...d.values, [col.key]: value }, errors, lastKey: col.key });
    if (move === "down") void finishDraftRef.current(col.key);
  };

  // A click anywhere outside the draft row (and its toolbar and open pickers) finishes it.
  const draftId = draft?.id;
  React.useEffect(() => {
    if (!draftId) return;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return; // a right or middle click is not "clicking away"
      const el = e.target instanceof Element ? e.target : null;
      // the draft row, its toolbar, open pickers, menus (a header menu, a select) and the new-row drawer are not "away"
      const own = `[data-row-id="${draftId}"], [data-new-row-toolbar], [data-slot=popover-content], [data-slot=dropdown-menu-content], [data-slot=dropdown-menu-trigger], [data-slot=select-content], [data-slot=sheet-content], [data-slot=sheet-overlay], [data-slot=dialog-content], [data-slot=dialog-overlay]`;
      if (!el || el.closest(own)) return;
      // a text editor still open in the draft commits on blur, just after this event
      setTimeout(() => void finishDraftRef.current(null), 50);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [draftId]);

  // "New row" moves the keyboard to the draft: its first editable DATA cell (not the select checkbox cell) is active, so Enter opens its editor.
  React.useEffect(() => {
    if (!draftId) return;
    const frame = requestAnimationFrame(() => {
      const wrap = wrapRef.current;
      const cell = wrap?.querySelector<HTMLElement>(`[data-row-id="${draftId}"] [role=gridcell][data-column]:not([aria-readonly=true])`);
      cell?.click();
      wrap?.querySelector<HTMLElement>("[role=grid]")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [draftId]);

  if (!grouped && rows.isError && !rows.data) {
    return (
      <EmptyState
        className="py-24"
        title="Rows could not be loaded"
        description="Something went wrong while loading this table."
        action={<Button variant="outline" size="sm" onClick={() => void rows.refetch()}>Retry</Button>}
      />
    );
  }
  if (meta.isError || myAccess.isError) {
    return <EmptyState className="py-24" title="This table could not be loaded" description="It may not exist, or you may not have access to it." />;
  }

  // What the flat grid and every group's grid share
  const sharedGridProps: GroupGridProps = {
    "aria-label": meta.data?.name,
    columns: drawnColumns,
    pinnedEnd: placement === "pinned" ? PIN_ACTION : undefined,
    getRowId: (r) => r.id,
    layout,
    onLayoutChange,
    sorting: sortsToGrid(effective.sorts),
    onSortingChange: (next) => {
      const r = applyGridSorting(effective.sorts, next);
      setSortHint(r.hint ? (r.message ?? SORT_LIMIT_HINT) : null);
      if (!r.hint) onStateChange({ ...effective, sorts: r.sorts });
    },
    onRowOpen: (row, { newTab }) => {
      if (draft && row.id === draft.id) return;
      if (newTab) window.open(href(tableId, row.id), "_blank", "noopener");
      else onOpenRow?.(row.id);
    },
    rowLabel: (r) => r.displayId,
    cellAttrs,
    renderColumnFilter,
    columnBadge,
    getCellState,
    commitUnchanged: isDraftRow,
    onCellEdit: (row, id, value, move) => {
      const col = byKey.get(id);
      if (!col) return;
      if (draft && row.id === draft.id) editDraft(col, value, move);
      else cellSave.save(row, col, value);
    },
    onCellCancel: (row, id) => {
      if (entries.get(cellKey(row.id, id))?.error) cellSave.revert(row.id, id);
    },
    onEditingChange: setEditing,
  };

  return (
    <CellEnvProvider value={env}>
      <div ref={wrapRef} className="flex min-h-0 flex-1 flex-col">
        {canCreate && (
          <div data-new-row-toolbar className="flex items-center gap-2 border-b px-3 py-1.5">
            <Button
              variant="outline"
              size="xs"
              disabled={!!draft || grouped}
              title={grouped ? "Ungroup to add a row in the grid" : undefined}
              onClick={() => {
                createRow.reset();
                setCreated(null);
                setDraft({ id: uuidv7(), values: {}, errors: {}, lastKey: null, message: null, orphans: [], orphanKey: null });
              }}
            >
              <PlusIcon /> New row
            </Button>
            {onNewRowInForm && (
              <Button variant="outline" size="xs" onClick={onNewRowInForm}>
                Add via form
              </Button>
            )}
            {draft && (
              <Button size="xs" disabled={creating || !hasAnyValue(visibleColumns.filter(editableCol), draft.values)} onClick={() => void finishDraft(null)}>
                Create row
              </Button>
            )}
            {draft && (
              <Button variant="ghost" size="xs" aria-label="Discard draft" disabled={creating} onClick={() => setDraft(null)}>
                Discard
              </Button>
            )}
            {draft?.message && (
              <span role="alert" className="text-xs text-destructive">
                {draft.message}
              </span>
            )}
            {created && !draft && (
              <span role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                Created {created.displayId}
                {onOpenRow && (
                  <Button variant="link" size="xs" onClick={() => onOpenRow(created.id)}>
                    Open
                  </Button>
                )}
              </span>
            )}
          </div>
        )}
        {previewNotice && (
          <div role="status" className="flex items-center gap-2 border-b bg-muted px-3 py-1.5 text-sm">
            <span>{previewNotice}</span>
            <button type="button" aria-label="Dismiss notice" className="rounded-sm p-0.5 text-muted-foreground hover:bg-accent" onClick={() => setNoticeDismissed(true)}>
              ×
            </button>
          </div>
        )}
        {/* While rows are selected the bar takes the toolbar's place; the toolbar stays mounted (hidden) so its search, grouping and sort are not lost */}
        {bulkable && (
          <BulkBar
            tableId={tableId}
            rowIds={selectedIds}
            labelOf={labelOf}
            editColumns={bulkColumns}
            members={memberList.data}
            canArchive={canArchive}
            canTransition={!readOnly && (meta.data?.workflows.length ?? 0) > 0}
            versionOf={versionOf}
            onSelectionAfter={(failed) => setSelection(Object.fromEntries(failed.filter((id) => loadedIds.has(id)).map((id) => [id, true])))}
            onClear={() => {
              setSelection({});
              // the Clear button goes away with the bar: the keyboard lands on the grid, not on the page
              requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-slot="data-grid"]')?.focus());
            }}
          />
        )}
        {ready && (
          <div data-table-toolbar hidden={toolbarHidden(selectedIds.length)}>
            <Toolbar
              aria-label="Table toolbar"
              search={<SearchBox value={effective.search} onCommit={(search) => onStateChange({ ...effective, search }, { history: "replace" })} />}
              items={[
                {
                  id: "group",
                  priority: 1,
                  label: "Group by",
                  content: (
                    <GroupByMenu columns={visibleColumns} value={groupCol?.key ?? null} onChange={(groupBy) => {
                      // an unsaved draft row is not shown in group mode: it must not come back stale after ungrouping
                      setDraft(null);
                      onStateChange({ ...effective, groupBy }, { history: "replace" });
                    }} />
                  ),
                },
                {
                  id: "sort",
                  priority: 1,
                  label: "Sort",
                  content: <SortMenu columns={visibleColumns} sorts={effective.sorts} hint={sortHint} onChange={(sorts) => { setSortHint(null); onStateChange({ ...effective, sorts }); }} />,
                },
                ...(sortHint ? [{ id: "sort-hint", priority: 1 as const, label: "Sort hint", content: <span role="status" className="text-xs whitespace-nowrap text-muted-foreground">{sortHint}</span> }] : []),
                {
                  id: "columns",
                  // priority 1: a collapsed item can only be a menu entry (`onSelect`), and this one is a popover that needs its own button
                  priority: 1,
                  label: "Columns",
                  // the same layout the header menu's "Hide column" writes: one list, one saved state
                  content: <DataGridColumnsPopover columns={gridColumns} layout={layout} onLayoutChange={onLayoutChange} />,
                },
                ...(canExport ? [{ id: "export", priority: 2 as const, label: exporter.busy ? "Exporting…" : "Export CSV", icon: <DownloadIcon />, disabled: exporter.busy, onSelect: () => void exporter.run(), content: <ExportButton tableId={tableId} tableName={meta.data?.name} params={exportParams} exporter={exporter} /> }] : []),
              ]}
              count={rowCount ? <span role="status" data-row-count>{rowCount}</span> : undefined}
            />
          </div>
        )}
        {ready && (
          <div data-filter-bar className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5">
            <FilterBuilder tableId={tableId} columns={visibleColumns} filters={effective.filters} search={effective.search} viewAs={viewAs} onChange={setFilters} />
            {subsetChip}
            <FilterChips tableId={tableId} columns={visibleColumns} filters={effective.filters} search={effective.search} viewAs={viewAs} onChange={setFilters} />
          </div>
        )}
        {groupCol ? (
          <GroupView key={groupCol.id} tableId={tableId} column={groupCol} state={query} enabled={ready} viewAs={viewAs} gridProps={sharedGridProps} selectable={bulkable} selection={selection} onSelectionChange={setSelection} loadedRows={onScreen} onGroupRows={onGroupRows} />
        ) : (
          <DataGrid<RowDTO>
            {...sharedGridProps}
            data={data}
            selectable={bulkable}
            selection={selection}
            onSelectionChange={setSelection}
            hasMore={rows.hasNextPage && !rows.isFetchNextPageError}
            loadingMore={rows.isFetchingNextPage}
            onLoadMore={loadMore}
            loading={!ready || rows.isPending}
            totalCount={rows.data?.pages[0]?.totalIsEstimate ? -1 : total}
            emptyState={<p className="py-16 text-sm text-muted-foreground">{readOnly ? "No rows" : "No rows yet"}</p>}
          />
        )}
        {rows.isFetchNextPageError && (
          <div role="alert" className="flex items-center gap-3 border-t bg-muted px-3 py-1.5 text-sm">
            <span>More rows could not be loaded.</span>
            <Button variant="outline" size="xs" onClick={() => void rows.fetchNextPage()}>
              Retry
            </Button>
          </div>
        )}
        {conflict && (
          <div ref={conflictRef} role="dialog" aria-label="Edit conflict" className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-50 w-96 -translate-x-1/2 rounded-lg border bg-popover p-3 text-sm shadow-lg">
            <p className="font-medium">{conflict.col.label} was changed by someone else</p>
            <p className="mt-1 text-muted-foreground">
              Theirs: <span className="text-foreground">{conflictText(conflict.col, conflict.error.current)}</span>
            </p>
            <p className="text-muted-foreground">
              Yours: <span className="text-foreground">{conflictText(conflict.col, undefined, conflict.mine)}</span>
            </p>
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="outline" size="xs" onClick={() => cellSave.resolveConflict(conflict.rowId, conflict.col, "reload")}>
                Reload cell
              </Button>
              <Button size="xs" onClick={() => cellSave.resolveConflict(conflict.rowId, conflict.col, "mine")}>
                Keep mine
              </Button>
            </div>
          </div>
        )}
      </div>
    </CellEnvProvider>
  );
}
