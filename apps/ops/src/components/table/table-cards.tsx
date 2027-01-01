"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowDownUpIcon, ChevronRightIcon, PlusIcon, SearchIcon } from "lucide-react";
import type { ColumnDTO, EffectiveAccess, MyAccessDTO, RowDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@wb/ui/components/sheet";
import { Skeleton } from "@wb/ui/components/skeleton";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import {
  CellEnvProvider,
  cellRenderer,
  effectiveState,
  FilterBuilder,
  FilterChips,
  liveColumns,
  rawValue,
  SEARCH_DELAY_MS,
  searchIntent,
  SEARCH_HINT,
  shownColumns,
  useMemberNames,
  useMyAccess,
  useRows,
  useTableMeta,
  type CellEnv,
  type StateChangeOptions,
} from "@wb/core/table-grid";
import type { TableViewState } from "@wb/core/table-grid/state";
import { pickCardColumns } from "./card-columns";
import { cardSortLabel, cardSortOptions, cardSortView, chooseSortDirection, chooseSortField, extraKeysNote } from "./card-sort";

export interface TableCardsProps {
  tableId: string;
  state: TableViewState;
  onStateChange: (next: TableViewState, o?: StateChangeOptions) => void;
  /** "View as" preview: their access and rows (the preview never writes). */
  accessOverride?: EffectiveAccess;
  viewAs?: string;
  rowHref: (tableId: string, rowId: string) => string;
  /** Opens the new-row form; the button shows only to someone who may create rows. */
  onNewRow?: () => void;
  /** Only these rows (the "Waiting on me" filter) and its chip. */
  rowIds?: readonly string[];
  subsetChip?: React.ReactNode;
}

/**
 * The table on a phone (below 768px): one card per row (title, status pill, a few key columns) that opens the record,
 * with search, the same filters as the grid and a one-field sort. Read-only by design: editing, grouping and bulk actions stay on the grid.
 */
export function TableCards({ tableId, state, onStateChange, accessOverride, viewAs, rowHref, onNewRow, rowIds, subsetChip }: TableCardsProps) {
  const meta = useTableMeta(tableId);
  const myAccess = useMyAccess(tableId);
  const members = useMemberNames(meta.data?.workspaceId);
  const access: Pick<MyAccessDTO, "columns" | "actions"> | undefined = accessOverride ?? myAccess.data;
  const allColumns = React.useMemo(() => liveColumns(meta.data?.columns ?? []), [meta.data]);
  const visible = React.useMemo(() => shownColumns(allColumns, access), [allColumns, access]);
  // never send a clause on a column the viewer cannot use
  const effective = React.useMemo(() => (access ? effectiveState(state, allColumns, access).state : state), [state, allColumns, access]);
  const query = React.useMemo(() => (rowIds ? { ...effective, rowIds } : effective), [effective, rowIds]);
  const rows = useRows(tableId, query, { enabled: !!access && !!meta.data, viewAs });
  const picked = React.useMemo(() => pickCardColumns(visible, meta.data?.titleColumnId ?? null), [visible, meta.data?.titleColumnId]);
  // cards are pill-only: the card is the link, a transition menu inside it would nest controls
  const env = React.useMemo<CellEnv>(() => ({ members, rowHref, tableId, readOnly: true }), [members, rowHref, tableId]);
  const setFilters = (filters: TableViewState["filters"], o?: StateChangeOptions) => onStateChange({ ...effective, filters }, o);

  if (meta.isError || myAccess.isError) {
    return <EmptyState className="py-16" title="This table could not be loaded" description="It may not exist, or you may not have access to it." />;
  }
  const list = rows.data?.pages.flatMap((p) => p.rows) ?? [];
  const ready = !!meta.data && !!access;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto">
      {ready && (
        <div className="flex flex-col gap-2 border-b p-3">
          <CardSearch value={effective.search} onCommit={(search) => onStateChange({ ...effective, search }, { history: "replace" })} />
          <div className="flex flex-wrap items-center gap-2">
            {onNewRow && access?.actions.includes("create") && (
              <Button size="sm" className="order-last ml-auto" onClick={onNewRow}>
                <PlusIcon /> New row
              </Button>
            )}
            <FilterBuilder tableId={tableId} columns={visible} filters={effective.filters} search={effective.search} viewAs={viewAs} onChange={setFilters} />
            <CardSort columns={allColumns} access={access} sorts={effective.sorts} onChange={(sorts) => onStateChange({ ...effective, sorts })} />
            {subsetChip}
            <FilterChips tableId={tableId} columns={visible} filters={effective.filters} search={effective.search} viewAs={viewAs} onChange={setFilters} />
          </div>
        </div>
      )}
      <CellEnvProvider value={env}>
        {!ready || rows.isPending ? (
          <CardSkeletons />
        ) : rows.isError && !rows.data ? (
          <ErrorState title="Rows could not be loaded" description="Something went wrong while loading this table." onRetry={() => void rows.refetch()} retrying={rows.isFetching} />
        ) : list.length === 0 ? (
          <EmptyState className="py-16" title="No rows" description={effective.filters.length || effective.search ? "Nothing matches the search or filters." : "This table has no rows yet."} />
        ) : (
          <ul aria-label={meta.data?.name} className="flex flex-col gap-2 p-3">
            {list.map((row) => (
              <li key={row.id}>
                <RowCard row={row} columns={picked} href={rowHref(tableId, row.id)} />
              </li>
            ))}
          </ul>
        )}
      </CellEnvProvider>
      {rows.hasNextPage && !rows.isFetchNextPageError && (
        <div className="p-3 pt-0">
          <Button variant="outline" className="h-11 w-full" disabled={rows.isFetchingNextPage} onClick={() => void rows.fetchNextPage()}>
            {rows.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      {rows.isFetchNextPageError && (
        <ErrorState variant="inline" title="More rows could not be loaded" onRetry={() => void rows.fetchNextPage()} retrying={rows.isFetchingNextPage} />
      )}
    </div>
  );
}

function RowCard({ row, columns, href }: { row: RowDTO; columns: ReturnType<typeof pickCardColumns>; href: string }) {
  const { title, status, fields } = columns;
  return (
    <Link
      href={href}
      data-testid="table-card"
      className="flex min-h-11 items-start gap-3 rounded-lg border bg-card p-3 text-card-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 break-words text-base font-medium">{title ? <Value col={title} row={row} /> : row.displayId}</span>
          {status && <span className="shrink-0"><Value col={status} row={row} /></span>}
        </div>
        {title && title.type !== "auto_number" && <span className="text-xs text-muted-foreground">{row.displayId}</span>}
        {fields.length > 0 && (
          <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
            {fields.map((c) => (
              <React.Fragment key={c.id}>
                <dt className="text-muted-foreground">{c.label}</dt>
                <dd className="min-w-0 break-words">
                  <Value col={c} row={row} />
                </dd>
              </React.Fragment>
            ))}
          </dl>
        )}
      </div>
      <ChevronRightIcon className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Link>
  );
}

function Value({ col, row }: { col: ColumnDTO; row: RowDTO }) {
  const render = React.useMemo(() => cellRenderer(col), [col]);
  return <>{render({ row, value: rawValue(col, row) }) ?? <span className="text-muted-foreground" aria-label="Empty">–</span>}</>;
}

function CardSkeletons() {
  return (
    <div className="flex flex-col gap-2 p-3" aria-busy="true" aria-label="Loading rows">
      {[0, 1, 2, 3, 4].map((i) => (
        <Skeleton key={i} className="h-24 w-full rounded-lg" />
      ))}
    </div>
  );
}

/** Search as the grid toolbar does it: applied after a pause or on Enter, nothing under 3 characters (the hint shows). */
function CardSearch({ value, onCommit }: { value: string | null; onCommit: (search: string | null) => void }) {
  const [text, setText] = React.useState(value ?? "");
  const applied = React.useRef(value ?? "");
  const commitRef = React.useRef(onCommit);
  React.useEffect(() => {
    commitRef.current = onCommit;
  });
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    if ((value ?? "") !== applied.current) {
      applied.current = value ?? "";
      setText(value ?? "");
    }
  }, [value]);
  React.useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const commit = (t: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const intent = searchIntent(t);
    const next = intent.kind === "apply" ? intent.value : null;
    if ((next ?? "") === applied.current) return;
    applied.current = next ?? "";
    commitRef.current(next);
  };
  const short = text.trim().length > 0 && searchIntent(text).kind !== "apply";
  return (
    <div className="flex flex-col gap-1">
      <div className="relative">
        <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          type="search"
          inputMode="search"
          enterKeyHint="search"
          aria-label="Search rows"
          placeholder="Search"
          className="h-11 pl-9 text-base"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => commit(e.target.value), SEARCH_DELAY_MS);
          }}
          onKeyDown={(e) => e.key === "Enter" && commit(e.currentTarget.value)}
        />
      </div>
      {short && <p className="text-xs text-muted-foreground">{SEARCH_HINT}</p>}
    </div>
  );
}

const NO_SORT = "__none";

/** "Sort": a button beside Filter that opens a sheet with one field (or None) and a direction. Further keys are set on the grid. */
function CardSort({ columns, access, sorts, onChange }: { columns: ColumnDTO[]; access: Pick<MyAccessDTO, "columns"> | undefined; sorts: TableViewState["sorts"]; onChange: (sorts: TableViewState["sorts"]) => void }) {
  const [open, setOpen] = React.useState(false);
  const options = React.useMemo(() => cardSortOptions(columns, access), [columns, access]);
  const view = cardSortView(sorts);
  const note = extraKeysNote(view.more);
  return (
    <>
      <Sheet open={open} onOpenChange={setOpen}>
        {/* a real trigger: Radix hands focus back to it when the sheet closes (Escape, the X or a tap outside) */}
        <SheetTrigger asChild>
          <Button type="button" variant="outline" size="sm" className="h-9 max-w-full">
            <ArrowDownUpIcon /> <span className="truncate">{cardSortLabel(sorts, columns)}</span>
          </Button>
        </SheetTrigger>
        <SheetContent side="bottom" className="gap-0" data-testid="card-sort-sheet">
          <SheetHeader>
            <SheetTitle>Sort</SheetTitle>
            <SheetDescription>Order the cards by one field.</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-3 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
            <div className="flex flex-col gap-1.5">
              <Label id="card-sort-field">Sort by</Label>
              <Select value={view.column ?? NO_SORT} onValueChange={(v) => onChange(chooseSortField(sorts, v === NO_SORT ? null : v))}>
                <SelectTrigger aria-labelledby="card-sort-field" className="h-11 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_SORT}>None</SelectItem>
                  {/* a key set elsewhere (a link, a saved view) on a column this list does not offer still shows, so the field is never blank */}
                  {view.column !== null && !options.some((c) => c.key === view.column) && (
                    <SelectItem value={view.column}>{columns.find((c) => c.key === view.column)?.label ?? view.column}</SelectItem>
                  )}
                  {options.map((c) => (
                    <SelectItem key={c.key} value={c.key}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div role="group" aria-label="Direction" className="grid grid-cols-2 gap-2">
              {(["asc", "desc"] as const).map((dir) => (
                <Button
                  key={dir}
                  type="button"
                  variant={view.dir === dir ? "default" : "outline"}
                  className="h-11"
                  aria-pressed={view.dir === dir}
                  disabled={view.column === null}
                  onClick={() => onChange(chooseSortDirection(sorts, dir))}
                >
                  {dir === "asc" ? "Ascending" : "Descending"}
                </Button>
              ))}
            </div>
            {note && <p role="note" className="text-sm text-muted-foreground">{note}</p>}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
