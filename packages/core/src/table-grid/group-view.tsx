"use client";

import * as React from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { ColumnDTO, FacetValue, RowDTO } from "@wb/types";
import { DataGrid, useRowHeight, type DataGridProps } from "@wb/ui/blocks/data-grid";
import { Button } from "@wb/ui/components/button";
import { GROUP_LIMIT, groupClause, initialOpenGroups, orderGroups, withGroupClause } from "./group";
import type { TableViewState } from "./state";
import { barRoom, groupBoxHeight, groupScrolls } from "./group-height";
import { useGroupCounts, useRows, type RowSubset } from "./use-table-query";

/** The grid settings every group's rows share (columns, layout, sort, cell state, editing): the flat grid's, minus its data and paging. */
export type GroupGridProps = Omit<
  DataGridProps<RowDTO>,
  "data" | "hasMore" | "loadingMore" | "onLoadMore" | "loading" | "totalCount" | "emptyState" | "className" | "selectable" | "selection" | "onSelectionChange"
  | "header" | "scrollLeft" | "onScrollLeftChange" | "selectAll" | "onHeaderMenuRequest" | "headerMenuRequest"
>;

const ROW_HEIGHT = 32;
/** A group's grid grows with its rows up to this height, then scrolls (and loads the next page). */
const MAX_GROUP_HEIGHT = 384;

/** A group's key among its siblings: the value and its JSON type (`"1"` and `1` are different groups). */
const keyOf = (column: ColumnDTO, value: FacetValue["value"]) => `${column.id}\u0000${value === null ? "empty" : `${typeof value}:${String(value)}`}`;

/** "Alpha · 2": the server's label (its "(Empty)" for no value, nothing for a link the reader may not see) and the count. */
function groupTitle(v: FacetValue): string {
  return `${v.label || (v.value === null ? "(Empty)" : "(Hidden)")} · ${v.count}`;
}

export interface GroupViewProps {
  tableId: string;
  column: ColumnDTO;
  /** The access-pruned state: every filter and the search apply to the counts and to each group's rows. */
  state: TableViewState & RowSubset;
  enabled: boolean;
  /** "View as" subject (`role:<key>`|`user:<id>`): counts and each group's rows are the subject's. */
  viewAs?: string;
  gridProps: GroupGridProps;
  /** Rows can be ticked (the flat grid's rule); a group's grid shows the one selection of the whole list. */
  selectable: boolean;
  selection: Record<string, boolean>;
  onSelectionChange: (selection: Record<string, boolean>) => void;
  /** Every row the open groups have loaded: what the one header's tick box selects. */
  loadedRows: readonly RowDTO[];
  /** The rows an open group has loaded; `null` when the group closes or unmounts. */
  onGroupRows: (groupKey: string, rows: RowDTO[] | null) => void;
}

/**
 * The grid in group mode: one collapsible header per value of the grouped column ("Alpha · 2", in the server's order, reversed
 * under a descending sort on that column), and, for an expanded group, its rows loaded with the extra clause for that value
 * (keyset paging per group). Up to `OPEN_GROUPS_LIMIT` groups start open, more start closed; after that only the person's
 * clicks open or close a group. The counts follow the active filters and search.
 */
export function GroupView({ tableId, column, state, enabled, viewAs, gridProps, selectable, selection, onSelectionChange, loadedRows, onGroupRows }: GroupViewProps) {
  const idBase = React.useId();
  const groups = useGroupCounts(tableId, column.id, state, { enabled, viewAs });
  // `null` until the counts first arrive for this grouping (the view is keyed by the grouped column): then the few groups open once
  const [openSet, setOpen] = React.useState<ReadonlySet<string> | null>(null);
  if (openSet === null && groups.data && groups.data.values.length > 0) setOpen(new Set(initialOpenGroups(groups.data.values.map((v) => keyOf(column, v.value)))));
  const open = openSet ?? new Set<string>();
  // One sideways scroll for the header strip and every group; one column menu, on the strip, for a shortcut pressed in any group.
  const [scrollLeft, setScrollLeft] = React.useState(0);
  const [menuRequest, setMenuRequest] = React.useState<{ columnId: string; nonce: number } | undefined>(undefined);
  const onHeaderMenuRequest = React.useCallback((columnId: string) => setMenuRequest((m) => ({ columnId, nonce: (m?.nonce ?? 0) + 1 })), []);
  // The classic scrollbar's size, read ONCE from a probe (0 on overlay scrollbars). Every grid and the strip leave it free on the right, except a group that
  // scrolls up and down (it has the bar itself), and every box adds it below for the sideways bar: no size here depends on what a grid laid out.
  const probeShown = !!groups.data && groups.data.values.length > 0;
  const [bar, setBar] = React.useState(0);
  const probe = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const el = probe.current;
    if (el) setBar(el.offsetWidth - el.clientWidth);
  }, [probeShown]); // the probe is only rendered once the groups are (after the loading/error/empty returns)
  // Focus inside the view when a filter's rows arrive and remove the group that held it: the browser drops it on the page body, so it goes to the strip.
  const viewRef = React.useRef<HTMLDivElement>(null);
  const focusWasInside = React.useRef(false);
  React.useLayoutEffect(() => {
    const view = viewRef.current;
    if (!focusWasInside.current || !view) return;
    const active = document.activeElement;
    if (active && active !== document.body && view.contains(active)) return;
    if (active && active !== document.body) {
      focusWasInside.current = false; // focus is somewhere else on purpose
      return;
    }
    focusWasInside.current = false;
    // the strip is the first grid in the view
    Array.from(view.getElementsByTagName("*") as HTMLCollectionOf<HTMLElement>).find((el) => el.getAttribute("role") === "grid")?.focus({ preventScroll: true });
  }, [groups.data]);
  // After a Filter applied from a group's cell: once the new group counts arrive, the focus goes to the first cell of the same column in the same group, or if
  // that group is gone to the first open group left, or if none is left to the strip. `armed` holds what the Filter was opened from until then.
  // The move is decided here, after the re-render, from the query of the filter now in force: it runs once the filter has changed since the Filter was opened
  // AND the counts for it are really here (not the previous counts kept as a placeholder). The close callback only arms it: at that moment the grid may not have
  // re-rendered with the new filter yet, so nothing about the counts can be read from it. A cached result passes both tests on the same render.
  const filterKey = JSON.stringify([state.filters, state.search, state.rowIds]);
  const armed = React.useRef<{ columnId: string; groupKey: string | null; at: number; changed: boolean } | null>(null);
  const lastChange = React.useRef(0);
  const [armTick, setArmTick] = React.useState(0);
  const [focusTo, setFocusTo] = React.useState<{ columnId: string; groupKey: string; nonce: number } | undefined>(undefined);
  const lastGroup = React.useRef<string | null>(null); // the group whose cell last had focus: where the Filter was opened from
  React.useEffect(() => {
    lastChange.current = Date.now();
    if (armed.current) armed.current.changed = true;
  }, [filterKey]);
  const onFilterApplied = React.useCallback((columnId: string) => {
    const here = document.activeElement instanceof Element ? document.activeElement.closest("[data-group]") : null;
    const now = Date.now();
    // the Apply that closed the popover has usually changed the filter already (a moment ago); a later change is awaited otherwise
    armed.current = { columnId, groupKey: here?.getAttribute("data-group") ?? lastGroup.current, at: now, changed: now - lastChange.current < 1500 };
    setArmTick((t) => t + 1);
  }, []);
  const emptyRef = React.useRef<HTMLParagraphElement>(null);
  React.useEffect(() => {
    const a = armed.current;
    if (!a || !a.changed || !groups.data || groups.isPlaceholderData) return;
    armed.current = null;
    if (Date.now() - a.at > 10_000) return;
    // focus moved to another control meanwhile (the search box, say): leave it there
    const now = document.activeElement;
    if (now && now !== document.body && !viewRef.current?.contains(now)) return;
    const keys = orderGroups(groups.data.values, state.sorts, column.key).map((v) => keyOf(column, v.value));
    if (keys.length === 0) {
      emptyRef.current?.focus({ preventScroll: true }); // no group left, and no strip in the empty view: the "No rows" text takes it
      return;
    }
    const target = a.groupKey && keys.includes(a.groupKey) && open.has(a.groupKey) ? a.groupKey : (keys.find((k) => open.has(k)) ?? null);
    if (target !== null) {
      setFocusTo((f) => ({ columnId: a.columnId, groupKey: target, nonce: (f?.nonce ?? 0) + 1 }));
      return;
    }
    // every group left is collapsed: its header is the focusable, ringed thing
    const sections = Array.from(viewRef.current?.getElementsByTagName("section") ?? []);
    const first = sections.find((el) => el.getAttribute("data-group") === keys[0]);
    Array.from(first?.getElementsByTagName("div") ?? []).find((el) => el.getAttribute("role") === "rowheader")?.focus({ preventScroll: true });
  }, [groups.data, groups.isPlaceholderData, filterKey, armTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const loadedSelected = loadedRows.filter((r) => selection[r.id]).length;
  const selectAll = {
    checked: loadedRows.length > 0 && loadedSelected === loadedRows.length ? true : loadedSelected > 0 ? ("indeterminate" as const) : false,
    onChange: (checked: boolean) => {
      const next = { ...selection };
      for (const r of loadedRows) {
        if (checked) next[r.id] = true;
        else delete next[r.id];
      }
      onSelectionChange(next);
    },
  };
  const toggle = (k: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(k)) next.add(k);
      return next;
    });

  if (groups.isError && !groups.data) {
    return (
      <div role="alert" className="flex items-center gap-3 px-3 py-6 text-sm">
        <span>The groups could not be loaded.</span>
        <Button variant="outline" size="xs" onClick={() => void groups.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!groups.data) return <p className="px-3 py-6 text-sm text-muted-foreground">Loading groups…</p>;
  if (groups.data.values.length === 0) return (
      <p ref={emptyRef} tabIndex={-1} className="px-3 py-16 text-sm text-muted-foreground outline-none focus:ring-2 focus:ring-ring">
        No rows
      </p>
    );

  const more = groups.data.partial || groups.data.values.length >= GROUP_LIMIT;
  return (
    <div
      ref={viewRef}
      data-group-view
      data-autosize-scope
      onFocusCapture={(e) => {
        focusWasInside.current = true;
        const g = e.target instanceof Element ? e.target.closest("[data-group]") : null;
        if (g) lastGroup.current = g.getAttribute("data-group");
      }}
      onBlurCapture={(e) => {
        // moving focus to another control (not just losing it because the focused element was removed) ends the claim
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) {
          focusWasInside.current = false;
          armed.current = null;
        }
      }}
      className="min-h-0 flex-1 overflow-auto">
      <div ref={probe} aria-hidden className="pointer-events-none invisible absolute size-16 overflow-scroll" />
      {groups.isError && (
        <div role="alert" className="flex items-center gap-3 border-b bg-muted px-3 py-1.5 text-sm">
          <span>The groups could not be refreshed.</span>
          <Button variant="outline" size="xs" onClick={() => void groups.refetch()}>
            Retry
          </Button>
        </div>
      )}
      {more && (
        <p role="note" className="border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground">
          Some groups are not shown. Add a filter to narrow the rows.
        </p>
      )}
      <div className="sticky top-0 z-40 h-8 overflow-hidden border-b bg-muted pointer-coarse:h-11">
        {/* taller than its box: the strip's own sideways scrollbar falls below the clip, the wheel and the groups still move it */}
        <div className="flex h-14 flex-col pointer-coarse:h-[68px]" style={{ paddingRight: barRoom(bar) }}>
          <DataGrid<RowDTO>
            {...gridProps}
            rowHeight={ROW_HEIGHT}
            aria-label={gridProps["aria-label"] ? `${gridProps["aria-label"]} columns` : "Columns"}
            className="overflow-y-hidden"
            data={[]}
            selectable={selectable}
            selectAll={selectable ? selectAll : undefined}
            emptyState={<></>}
            scrollLeft={scrollLeft}
            onScrollLeftChange={setScrollLeft}
            headerMenuRequest={menuRequest}
            onFilterApplied={onFilterApplied}
          />
        </div>
      </div>
      {orderGroups(groups.data.values, state.sorts, column.key).map((v, i) => {
        const k = keyOf(column, v.value);
        const expanded = open.has(k);
        const bodyId = `${idBase}-${i}`;
        return (
          <section key={k} data-group={k}>
            <div role="treegrid" aria-label={`Group ${v.label || (v.value === null ? "(Empty)" : "(Hidden)")}`}>
              <div role="row">
                <div
                  role="rowheader"
                  tabIndex={0}
                  aria-expanded={expanded}
                  aria-controls={expanded ? bodyId : undefined}
                  className="flex cursor-pointer items-center gap-2 border-b bg-muted px-3 py-1.5 text-sm font-medium outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => toggle(k)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggle(k);
                    }
                  }}
                >
                  {expanded ? <ChevronDownIcon className="size-4 shrink-0" aria-hidden /> : <ChevronRightIcon className="size-4 shrink-0" aria-hidden />}
                  <span className="truncate">{groupTitle(v)}</span>
                </div>
              </div>
            </div>
            {expanded && (
              <div id={bodyId}>
                <GroupRows
                  groupKey={k}
                  title={groupTitle(v)}
                  tableId={tableId}
                  column={column}
                  value={v.value}
                  state={state}
                  enabled={enabled}
                  viewAs={viewAs}
                  gridProps={gridProps}
                  selectable={selectable}
                  selection={selection}
                  onSelectionChange={onSelectionChange}
                  onGroupRows={onGroupRows}
                  bar={bar}
                  scrollLeft={scrollLeft}
                  onScrollLeftChange={setScrollLeft}
                  onHeaderMenuRequest={onHeaderMenuRequest}
                  focusRequest={focusTo && focusTo.groupKey === k ? { columnId: focusTo.columnId, nonce: focusTo.nonce } : undefined}
                />
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

interface GroupRowsProps extends Pick<GroupViewProps, "tableId" | "column" | "state" | "enabled" | "viewAs" | "gridProps" | "selectable" | "selection" | "onSelectionChange" | "onGroupRows"> {
  /** The classic scrollbar's size (0 on overlay scrollbars). */
  bar: number;
  scrollLeft: number;
  onScrollLeftChange: (left: number) => void;
  onHeaderMenuRequest: (columnId: string) => void;
  focusRequest?: { columnId: string; nonce: number };
  groupKey: string;
  value: FacetValue["value"];
  title: string;
}

/** One expanded group: the view's rows narrowed to the group's value, 100 per page. */
function GroupRows({ groupKey, title, tableId, column, value, state, enabled, viewAs, gridProps, selectable, selection, onSelectionChange, onGroupRows, bar, scrollLeft, onScrollLeftChange, onHeaderMenuRequest, focusRequest }: GroupRowsProps) {
  const narrowed = React.useMemo(() => ({ ...state, filters: withGroupClause(state.filters, groupClause(column, value)) }), [state, column, value]);
  const rows = useRows(tableId, narrowed, { enabled, viewAs });
  const loaded = React.useMemo(() => rows.data?.pages.flatMap((p) => p.rows) ?? [], [rows.data]);
  // the list learns this group's rows when they change (`loaded` is memoized on the query data: no render loop), and that it left on unmount
  React.useEffect(() => onGroupRows(groupKey, loaded), [groupKey, loaded, onGroupRows]);
  React.useEffect(() => () => onGroupRows(groupKey, null), [groupKey, onGroupRows]);
  const failed = rows.isError && !rows.data;
  const { fetchNextPage } = rows;
  const loadMore = React.useCallback(() => void fetchNextPage(), [fetchNextPage]);
  const rowHeight = useRowHeight(ROW_HEIGHT); // the grid draws 44 px rows on a touch screen: the box must size to those, not to 32
  const height = groupBoxHeight({ loaded: loaded.length, hasNextPage: !!rows.hasNextPage, rowHeight, max: MAX_GROUP_HEIGHT, bar });
  const scrolls = groupScrolls({ loaded: loaded.length, hasNextPage: !!rows.hasNextPage, rowHeight, max: MAX_GROUP_HEIGHT });
  if (failed) {
    return (
      <div role="alert" className="flex items-center gap-3 border-b px-6 py-2 text-sm">
        <span>This group could not be loaded.</span>
        <Button variant="outline" size="xs" onClick={() => void rows.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col border-b" style={{ height, paddingRight: barRoom(bar, scrolls) }}>
      <DataGrid<RowDTO>
        {...gridProps}
        rowHeight={ROW_HEIGHT}
        header="screen-reader"
        className={scrolls ? "overflow-y-scroll" : "overflow-y-hidden"}
        scrollLeft={scrollLeft}
        onScrollLeftChange={onScrollLeftChange}
        onHeaderMenuRequest={onHeaderMenuRequest}
        focusRequest={focusRequest}
        aria-label={gridProps["aria-label"] ? `${gridProps["aria-label"]}: ${title}` : title}
        data={loaded}
        selectable={selectable}
        selection={selection}
        onSelectionChange={onSelectionChange}
        hasMore={rows.hasNextPage && !rows.isFetchNextPageError}
        loadingMore={rows.isFetchingNextPage}
        onLoadMore={loadMore}
        loading={rows.isPending}
        totalCount={rows.data?.pages[0]?.totalIsEstimate ? -1 : rows.data?.pages[0]?.total}
        emptyState={<p className="py-4 text-sm text-muted-foreground">No rows</p>}
      />
    </div>
  );
}
