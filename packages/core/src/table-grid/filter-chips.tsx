"use client";

import * as React from "react";
import { XIcon } from "lucide-react";
import { FILTER_OPS, flattenClauses, isFilterGroup, withinFilterLimits, type ColumnDTO, type FilterClause, type FilterGroup, type FilterItem } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { clauseLabel, visibleItems, isDatetimeType, removeClause, removeGroupAt, replaceClauseAt, setGroupAt } from "./clauses";
import { GroupCard, MAX_FILTERS, groupOfRows, rowsOfGroup, type Row } from "./filter-builder";
import { FilterPopover } from "./filter-popover";
import { useValueLabels } from "./use-facets-view";
import { formatDateTime } from "../format";

export interface FilterChipsProps {
  tableId: string;
  /** The columns the viewer can see: a clause on any other column shows no chip (it is still in `filters`). */
  columns: readonly ColumnDTO[];
  /** The whole filter list (the single source: chips, the header popover and the builder all edit it). */
  filters: FilterItem[];
  search?: string | null;
  viewAs?: string;
  onChange(next: FilterItem[]): void;
}

/** A value as a chip shows it: instants (ISO with a time) in the browser's zone, a plain day as is, everything else as is (labels are resolved by the caller). */
export function formatFilterValue(col: Pick<ColumnDTO, "type">, v: unknown): string {
  if (typeof v === "string" && isDatetimeType(col.type) && v.includes("T")) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return formatDateTime(v);
  }
  return String(v);
}

const valuesOf = (c: FilterClause): unknown[] => (Array.isArray(c.value) ? c.value : c.value === undefined || c.value === null ? [] : [c.value]);

/**
 * One chip per clause ("Stage is any of Alpha"), in the order of the list. Clicking a chip opens the same popover the
 * header uses, editing that clause in place; the cross removes it; "Clear all" empties the list. Nothing is kept here:
 * every change is a new filter list handed to `onChange`.
 */
export function FilterChips({ tableId, columns, filters, search, viewAs, onChange }: FilterChipsProps) {
  const byKey = React.useMemo(() => new Map(columns.map((c) => [c.key, c])), [columns]);
  // one chip per item; a group shows when every member is on a column the viewer can see
  const shown = filters.flatMap((item, index): ChipItem[] => {
    if (isFilterGroup(item)) return item.any.every((m) => byKey.has(m.column)) ? [{ kind: "group", group: item, index }] : [];
    const column = byKey.get(item.column);
    return column ? [{ kind: "clause", clause: item, index, column }] : [];
  });
  // Facet requests never carry a clause on a column the viewer cannot see (the effective, access-pruned filters).
  const facetFilters = React.useMemo(() => visibleItems(filters, byKey), [filters, byKey]);
  const wrapRef = React.useRef<HTMLDivElement>(null);

  // After a chip is removed with its cross, the keyboard stays in the bar: the chip now at that place, else the last
  // one, else the "Filters" button. It is applied when the filter list actually changes (the echo may lag behind).
  const refocus = React.useRef<{ pos: number; fallback: HTMLElement | null } | null>(null);
  React.useEffect(() => {
    const target = refocus.current;
    if (!target) return;
    refocus.current = null;
    const chips = Array.from(wrapRef.current?.querySelectorAll<HTMLElement>("[data-testid=filter-chip]") ?? []);
    const next = chips[Math.min(target.pos, chips.length - 1)]?.querySelector<HTMLElement>("button") ?? target.fallback;
    next?.focus();
  }, [filters]);
  const armRefocus = (pos: number, from: HTMLElement) => {
    refocus.current = { pos, fallback: from.closest("[data-filter-bar]")?.querySelector<HTMLElement>("[data-filter-builder]") ?? null };
  };

  if (shown.length === 0) return null;
  return (
    <div ref={wrapRef} className="flex flex-wrap items-center gap-1.5">
      <div role="list" aria-label="Active filters" className="flex flex-wrap items-center gap-1.5">
        {shown.map((item, pos) =>
          item.kind === "group" ? (
            <GroupChip
              key={`${item.index}:group`}
              tableId={tableId}
              columns={columns}
              byKey={byKey}
              group={item.group}
              index={item.index}
              filters={filters}
              facetFilters={facetFilters}
              search={search}
              viewAs={viewAs}
              onChange={onChange}
              onRemoveClick={(from) => armRefocus(pos, from)}
            />
          ) : (
            <Chip
              key={`${item.index}:${item.clause.column}`}
              tableId={tableId}
              column={item.column}
              clause={item.clause}
              index={item.index}
              filters={filters}
              facetFilters={facetFilters}
              search={search}
              viewAs={viewAs}
              onChange={onChange}
              onRemoveClick={(from) => armRefocus(pos, from)}
            />
          ),
        )}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={(e) => {
          armRefocus(-1, e.currentTarget);
          onChange([]);
        }}
      >
        Clear all
      </Button>
    </div>
  );
}

type ChipItem = { kind: "clause"; clause: FilterClause; index: number; column: ColumnDTO } | { kind: "group"; group: FilterGroup; index: number };

interface ChipProps extends Omit<FilterChipsProps, "columns"> {
  column: ColumnDTO;
  clause: FilterClause;
  index: number;
  /** The filters facet requests use: `filters` without clauses on columns the viewer cannot see. */
  facetFilters: FilterItem[];
  onRemoveClick(from: HTMLElement): void;
}

function Chip({ tableId, column, clause, index, filters, facetFilters, search, viewAs, onChange, onRemoveClick }: ChipProps) {
  const [open, setOpen] = React.useState(false);
  const labelOf = useValueLabels(tableId, column, valuesOf(clause), true);
  const text = clauseLabel(column, clause, (v) => labelOf(v) ?? formatFilterValue(column, v));
  return (
    <div role="listitem" data-testid="filter-chip" className="flex items-center rounded-full border bg-muted/50 text-xs">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className="max-w-72 truncate rounded-l-full py-1 pl-2.5 pr-1 hover:bg-accent focus-visible:bg-accent focus-visible:outline-none" title={text}>
            {text}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-80"
          aria-label={`Filter ${column.label}`}
          onInteractOutside={(e) => {
            const el = e.target instanceof Element ? e.target : null;
            if (el?.closest("[data-slot=select-content], [data-slot=popover-content], [data-slot=dropdown-menu-content]")) e.preventDefault();
          }}
        >
          <FilterPopover
            tableId={tableId}
            column={column}
            clause={clause}
            filters={facetFilters}
            search={search}
            viewAs={viewAs}
            onApply={(next) => {
              onChange(replaceClauseAt(filters, index, next));
              setOpen(false);
            }}
            onClose={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
      <button
        type="button"
        aria-label={`Remove filter ${text}`}
        className="rounded-r-full py-1 pl-0.5 pr-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:outline-none"
        onClick={(e) => {
          onRemoveClick(e.currentTarget);
          onChange(removeClause(filters, index));
        }}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}

/** One member of a group chip: "City is Pune", with value labels resolved like a plain chip's. */
function MemberText({ tableId, column, clause }: { tableId: string; column: ColumnDTO; clause: FilterClause }) {
  const labelOf = useValueLabels(tableId, column, valuesOf(clause), true);
  return <>{clauseLabel(column, clause, (v) => labelOf(v) ?? formatFilterValue(column, v))}</>;
}

interface GroupChipProps extends Omit<FilterChipsProps, "filters" | "onChange"> {
  columns: readonly ColumnDTO[];
  byKey: ReadonlyMap<string, ColumnDTO>;
  group: FilterGroup;
  index: number;
  filters: FilterItem[];
  facetFilters: FilterItem[];
  onChange(next: FilterItem[]): void;
  onRemoveClick(from: HTMLElement): void;
}

/**
 * An OR-group as one chip, "City is Pune or Hub is H-12 (+1)": the first two members, then how many more. Clicking it
 * opens the group's card (the builder's), applied with "Apply"; the cross removes the whole group.
 */
function GroupChip({ tableId, columns, byKey, group, index, filters, facetFilters, search, viewAs, onChange, onRemoveClick }: GroupChipProps) {
  const [open, setOpen] = React.useState(false);
  const [rows, setRows] = React.useState<Row[]>([]);
  const nextId = React.useRef(0);
  const newId = React.useCallback(() => nextId.current++, []);
  const choosable = React.useMemo(() => columns.filter((c) => FILTER_OPS[c.type].length > 0), [columns]);
  // the accessible name is the visible text (labels resolved per member by MemberText), referenced by id
  const uid = React.useId();
  const textId = `${uid}-text`;
  const rest = group.any.length - 2;
  const edited = groupOfRows(rows, byKey);
  // clauses elsewhere in the list; this group's members are the editor's rows
  const others = flattenClauses(filters).length - group.any.length;
  const fits = !!edited && withinFilterLimits(setGroupAt(filters, index, edited));
  return (
    <div role="listitem" data-testid="filter-chip" data-chip-kind="group" className="flex items-center rounded-full border bg-muted/50 text-xs">
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) setRows(rowsOfGroup(group, byKey, newId));
          setOpen(next);
        }}
      >
        <PopoverTrigger asChild>
          <button type="button" aria-labelledby={`${uid}-prefix ${textId}`} className="max-w-96 truncate rounded-l-full py-1 pl-2.5 pr-1 hover:bg-accent focus-visible:bg-accent focus-visible:outline-none">
            <span id={`${uid}-prefix`} className="sr-only">
              OR group:{" "}
            </span>
            <span id={textId}>
              {group.any.slice(0, 2).map((m, i) => (
                <React.Fragment key={i}>
                  {i > 0 && " or "}
                  <MemberText tableId={tableId} column={byKey.get(m.column)!} clause={m} />
                </React.Fragment>
              ))}
              {rest > 0 && ` (+${rest})`}
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-[32rem] max-w-[calc(100vw-2rem)]"
          aria-label="OR group"
          onInteractOutside={(e) => {
            const el = e.target instanceof Element ? e.target : null;
            if (el?.closest("[data-slot=select-content], [data-slot=popover-content], [data-slot=dropdown-menu-content]")) e.preventDefault();
          }}
        >
          <div className="space-y-2">
            <GroupCard
              ordinal={filters.slice(0, index + 1).filter(isFilterGroup).length}
              tableId={tableId}
              columns={choosable}
              byKey={byKey}
              rows={rows}
              facetFilters={facetFilters}
              search={search}
              viewAs={viewAs}
              canAddMember={others + rows.length < MAX_FILTERS}
              nextId={newId}
              onChange={setRows}
              onRemove={() => {
                onChange(removeGroupAt(filters, index));
                setOpen(false);
              }}
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="xs" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={!edited || !fits}
                onClick={() => {
                  if (!edited || !fits) return;
                  onChange(setGroupAt(filters, index, edited));
                  setOpen(false);
                }}
              >
                Apply
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>
      <button
        type="button"
        id={`${uid}-remove`}
        aria-label="Remove filter"
        aria-labelledby={`${uid}-remove ${textId}`}
        className="rounded-r-full py-1 pl-0.5 pr-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:outline-none"
        onClick={(e) => {
          onRemoveClick(e.currentTarget);
          onChange(removeGroupAt(filters, index));
        }}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}
