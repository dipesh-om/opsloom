"use client";

import * as React from "react";
import { FilterIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { FILTER_OPS, LIMITS, isFilterGroup, type ColumnDTO, type FilterClause, type FilterGroup, type FilterItem, type FilterOp } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import {
  ARRAY_OPS,
  defaultClause,
  groupStarters,
  denormalizeClause,
  filterOpsFor,
  isCompleteValue,
  normalizeClause,
  opLabel,
  popoverKindFor,
  valueForOp,
  visibleItems,
} from "./clauses";
import { FilterValueEditor } from "./filter-value-editor";
import { useFacetsView } from "./use-facets-view";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

/** A filter list may hold this many clauses (01 Global Constraints; the server refuses more). */
export const MAX_FILTERS = LIMITS.maxFilters;
/** A row edit is committed this long after the last change, so typing a number is one history entry, not one per key. */
export const BUILDER_COMMIT_DELAY_MS = 400;
/** An OR-group holds this many conditions (2-20) and a list this many groups (the server refuses more). */
const MIN_GROUP_MEMBERS = 2;
const MAX_GROUP_MEMBERS = 20;
const MAX_GROUPS = LIMITS.maxFilterGroups;

export interface FilterBuilderProps {
  tableId: string;
  /** The columns the viewer can see; only those with filter operators can be chosen. */
  columns: readonly ColumnDTO[];
  /** The whole filter list, AND-ed (the single source). */
  filters: FilterItem[];
  search?: string | null;
  viewAs?: string;
  /** `history: "replace"` while the user is still typing in an open builder; the first change of a session and discrete ones push. */
  onChange(next: FilterItem[], o?: { history: "push" | "replace" }): void;
}

export interface Row {
  id: number;
  clause: FilterClause;
}

/** A condition row, or an OR-group card with its member rows. */
type Entry = { kind: "clause"; id: number; clause: FilterClause } | { kind: "group"; id: number; rows: Row[] };

const selectClass = nativeSelectClass;

/**
 * The generic filter builder: one row per clause (column, operator from `FILTER_OPS`, value), "Add filter", "Add OR group" (a card of 2-20 rows,
 * any of which may match) and "All conditions must match". It edits the same list as the chips and the header popover. Rows it has not finished (no
 * value yet) live only here and are not sent; a finished row is committed a moment after the last change. A change made
 * elsewhere (a chip) replaces the rows.
 */
export function FilterBuilder(props: FilterBuilderProps) {
  const { filters, columns } = props;
  // the same number as the chips: clauses on columns the viewer cannot see are not counted
  const count = React.useMemo(() => {
    const keys = new Set(columns.map((c) => c.key));
    return filters.filter((c) => (isFilterGroup(c) ? c.any.every((m) => keys.has(m.column)) : keys.has(c.column))).length;
  }, [filters, columns]);
  const [open, setOpen] = React.useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" data-filter-builder>
          <FilterIcon /> Filters{count > 0 ? ` (${count})` : ""}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[36rem] max-w-[calc(100vw-2rem)]"
        aria-label="Filters"
        onInteractOutside={(e) => {
          const el = e.target instanceof Element ? e.target : null;
          if (el?.closest("[data-slot=select-content], [data-slot=popover-content], [data-slot=dropdown-menu-content]")) e.preventDefault();
        }}
      >
        <BuilderRows {...props} />
      </PopoverContent>
    </Popover>
  );
}

const sameList = (a: readonly FilterItem[], b: readonly FilterItem[]) => JSON.stringify(a) === JSON.stringify(b);

/** The member rows of a group (a member on a column the viewer cannot see has no row; the list is already access-pruned). */
export function rowsOfGroup(group: FilterGroup, byKey: ReadonlyMap<string, ColumnDTO>, nextId: () => number, keep: readonly Row[] = []): Row[] {
  return group.any.flatMap((c, i): Row[] => {
    const column = byKey.get(c.column);
    return column ? [{ id: keep[i]?.id ?? nextId(), clause: denormalizeClause(column, c) }] : [];
  });
}

/** What a group's rows send: every member complete and at least two; otherwise null (the card stays local). */
export function groupOfRows(rows: readonly Row[], byKey: ReadonlyMap<string, ColumnDTO>): FilterGroup | null {
  if (rows.length < MIN_GROUP_MEMBERS) return null;
  const any: FilterClause[] = [];
  for (const r of rows) {
    const col = byKey.get(r.clause.column);
    if (!col || !isCompleteValue(col, r.clause.op, r.clause.value)) return null;
    any.push(normalizeClause(col, r.clause));
  }
  return { any };
}


function BuilderRows({ tableId, columns, filters, search, viewAs, onChange }: FilterBuilderProps) {
  const byKey = React.useMemo(() => new Map(columns.map((c) => [c.key, c])), [columns]);
  const choosable = React.useMemo(() => columns.filter((c) => FILTER_OPS[c.type].length > 0), [columns]);
  // Facet requests use the effective filters: never a clause on a column the viewer cannot see.
  const facetFilters = React.useMemo(() => visibleItems(filters, byKey), [filters, byKey]);
  const nextId = React.useRef(0);
  const newId = React.useCallback(() => nextId.current++, []);
  const fromFilters = React.useCallback(
    (list: FilterItem[], keep: readonly Entry[] = []): Entry[] =>
      list.flatMap((item, i): Entry[] => {
        const prev = keep[i];
        if (isFilterGroup(item)) {
          const rows = rowsOfGroup(item, byKey, newId, prev?.kind === "group" ? prev.rows : []);
          return rows.length === item.any.length ? [{ kind: "group", id: prev?.kind === "group" ? prev.id : newId(), rows }] : [];
        }
        const column = byKey.get(item.column);
        // the list handed in is already access-pruned; a clause on an unknown column has no row
        return column ? [{ kind: "clause", id: prev?.kind === "clause" ? prev.id : newId(), clause: denormalizeClause(column, item) }] : [];
      }),
    [byKey, newId],
  );
  const [rows, setRows] = React.useState<Entry[]>(() => fromFilters(filters));
  // what this builder last handed to onChange: a `filters` prop equal to it is our own doing, any other is an outside edit
  const emitted = React.useRef<FilterItem[]>(filters);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // one history entry per editing session: the first commit pushes, later ones (still typing) replace it
  const started = React.useRef(false);

  const committed = React.useCallback(
    (list: readonly Entry[]): FilterItem[] =>
      list.flatMap((e): FilterItem[] => {
        if (e.kind === "group") {
          const g = groupOfRows(e.rows, byKey);
          return g ? [g] : [];
        }
        const col = byKey.get(e.clause.column);
        return col && isCompleteValue(col, e.clause.op, e.clause.value) ? [normalizeClause(col, e.clause)] : [];
      }),
    [byKey],
  );

  React.useEffect(() => {
    if (sameList(filters, emitted.current)) return;
    emitted.current = filters;
    started.current = false;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setRows((prev) => fromFilters(filters, prev));
  }, [filters, fromFilters]);

  const latest = React.useRef({ rows, onChange, committed });
  React.useEffect(() => {
    latest.current = { rows, onChange, committed };
  });
  const flush = React.useCallback((discrete = true) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const { rows: current, onChange: emit, committed: pick } = latest.current;
    const next = pick(current);
    if (sameList(next, emitted.current)) return;
    emitted.current = next;
    emit(next, { history: !discrete && started.current ? "replace" : "push" });
    started.current = !discrete;
  }, []);
  // a row edit (never an outside change) schedules a commit; closing the popover flushes it
  const schedule = React.useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => flush(false), BUILDER_COMMIT_DELAY_MS);
  }, [flush]);
  React.useEffect(() => () => flush(), [flush]);

  const edit = (next: Entry[]) => {
    setRows(next);
    latest.current.rows = next;
    schedule();
  };
  const setClause = (id: number, clause: FilterClause) => edit(rows.map((r) => (r.kind === "clause" && r.id === id ? { ...r, clause } : r)));
  const setGroupRows = (id: number, next: Row[]) => edit(rows.map((r) => (r.kind === "group" && r.id === id ? { ...r, rows: next } : r)));
  const remove = (id: number) => {
    edit(rows.filter((r) => r.id !== id));
    flush();
  };
  const add = () => {
    const first = choosable[0];
    if (first) edit([...rows, { kind: "clause", id: nextId.current++, clause: defaultClause(first) }]);
  };
  const addGroup = () => {
    const first = choosable[0];
    if (first) edit([...rows, { kind: "group", id: nextId.current++, rows: groupStarters(first).map((clause) => ({ id: nextId.current++, clause })) }]);
  };
  const total = rows.reduce((n, r) => n + (r.kind === "group" ? r.rows.length : 1), 0);
  const groupCount = rows.filter((r) => r.kind === "group").length;
  const full = total >= MAX_FILTERS;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">Filters</span>
        <span className="text-xs text-muted-foreground">All conditions must match</span>
      </div>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">No filters</p>}
      <div className="space-y-2" role="list" aria-label="Filter conditions">
        {rows.map((r, i) => {
          if (r.kind === "group") {
            return (
              <GroupCard
                key={r.id}
                ordinal={rows.slice(0, i + 1).filter((x) => x.kind === "group").length}
                tableId={tableId}
                columns={choosable}
                byKey={byKey}
                rows={r.rows}
                facetFilters={facetFilters}
                search={search}
                viewAs={viewAs}
                canAddMember={!full}
                nextId={newId}
                onChange={(next) => setGroupRows(r.id, next)}
                onRemove={() => remove(r.id)}
              />
            );
          }
          const column = byKey.get(r.clause.column);
          if (!column) return null;
          return (
            <BuilderRow
              key={r.id}
              label={`Condition ${i + 1}`}
              tableId={tableId}
              columns={choosable}
              column={column}
              clause={r.clause}
              filters={facetFilters}
              search={search}
              viewAs={viewAs}
              onChange={(c) => setClause(r.id, c)}
              onRemove={() => remove(r.id)}
            />
          );
        })}
      </div>
      <div className="flex items-center justify-between gap-2 border-t pt-2">
        <div className="flex gap-1">
          <Button type="button" variant="ghost" size="xs" disabled={full || choosable.length === 0} onClick={add}>
            <PlusIcon /> Add filter
          </Button>
          <Button type="button" variant="ghost" size="xs" disabled={full || groupCount >= MAX_GROUPS || choosable.length === 0 || total + MIN_GROUP_MEMBERS > MAX_FILTERS} onClick={addGroup}>
            <PlusIcon /> Add OR group
          </Button>
        </div>
        {full && <span className="text-xs text-muted-foreground">At most {MAX_FILTERS} conditions</span>}
        {!full && groupCount >= MAX_GROUPS && <span className="text-xs text-muted-foreground">At most {MAX_GROUPS} OR groups</span>}
      </div>
    </div>
  );
}

export interface GroupCardProps {
  /** 1-based number among the list's OR groups (names the card for assistive tech). */
  ordinal: number;
  tableId: string;
  columns: readonly ColumnDTO[];
  byKey: ReadonlyMap<string, ColumnDTO>;
  rows: Row[];
  facetFilters: FilterItem[];
  search?: string | null;
  viewAs?: string;
  /** False when the whole filter list is at its clause limit. */
  canAddMember: boolean;
  nextId(): number;
  onChange(rows: Row[]): void;
  onRemove(): void;
}

/** An OR-group card: 2-20 condition rows joined by "or"; the card itself is one "and" term of the list. */
export function GroupCard({ ordinal, tableId, columns, byKey, rows, facetFilters, search, viewAs, canAddMember, nextId, onChange, onRemove }: GroupCardProps) {
  const g = ordinal;
  const first = columns[0];
  return (
    <div role="listitem" data-testid="builder-group" aria-label={`OR group ${g}`} className="space-y-2 rounded-md border border-dashed p-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">Any of these match</span>
        <Button type="button" variant="ghost" size="xs" aria-label={`Remove OR group ${g}`} onClick={onRemove}>
          <Trash2Icon /> Remove group
        </Button>
      </div>
      <div className="space-y-1" role="list" aria-label={`OR group ${g} conditions`}>
        {rows.map((r, m) => {
          const column = byKey.get(r.clause.column);
          if (!column) return null;
          return (
            <React.Fragment key={r.id}>
              {m > 0 && <div className="px-1 text-xs uppercase text-muted-foreground">or</div>}
              <BuilderRow
                label={`Group ${g} condition ${m + 1}`}
                tableId={tableId}
                columns={columns}
                column={column}
                clause={r.clause}
                filters={facetFilters}
                search={search}
                viewAs={viewAs}
                canRemove={rows.length > MIN_GROUP_MEMBERS}
                onChange={(c) => onChange(rows.map((x) => (x.id === r.id ? { ...x, clause: c } : x)))}
                onRemove={() => onChange(rows.filter((x) => x.id !== r.id))}
              />
            </React.Fragment>
          );
        })}
      </div>
      <Button type="button" variant="ghost" size="xs" disabled={!canAddMember || rows.length >= MAX_GROUP_MEMBERS || !first} onClick={() => first && onChange([...rows, { id: nextId(), clause: defaultClause(first) }])}>
        <PlusIcon /> Add condition
      </Button>
      {rows.length >= MAX_GROUP_MEMBERS && <span className="text-xs text-muted-foreground"> At most {MAX_GROUP_MEMBERS} conditions</span>}
      {!groupOfRows(rows, byKey) && <p className="text-xs text-muted-foreground">Not applied yet: complete every condition</p>}
    </div>
  );
}

interface RowProps {
  /** Names the row's controls ("Condition 2", "Group 1 condition 2"). */
  label: string;
  tableId: string;
  columns: readonly ColumnDTO[];
  column: ColumnDTO;
  clause: FilterClause;
  filters: FilterItem[];
  search?: string | null;
  viewAs?: string;
  /** False when removing the row would break its group (a group keeps at least 2). */
  canRemove?: boolean;
  onChange(clause: FilterClause): void;
  onRemove(): void;
}

function BuilderRow({ label, tableId, columns, column, clause, filters, search, viewAs, canRemove = true, onChange, onRemove }: RowProps) {
  const list = ARRAY_OPS.has(clause.op);
  const facets = useFacetsView(tableId, column, filters, search, list, {
    viewAs,
    allowEmpty: popoverKindFor(column.type) !== "multi",
    selected: Array.isArray(clause.value) ? clause.value : undefined,
  });
  const setColumn = (key: string) => {
    const next = columns.find((c) => c.key === key);
    if (next) onChange(defaultClause(next));
  };
  const setOp = (op: FilterOp) => {
    const c: FilterClause = { column: clause.column, op };
    const value = valueForOp(op, clause.value, clause.op, column);
    if (value !== undefined) c.value = value;
    onChange(c);
  };
  const complete = isCompleteValue(column, clause.op, clause.value);
  return (
    <div role="listitem" data-testid="builder-row" className="space-y-1.5 rounded-md border p-2">
      <div className="flex items-center gap-2">
        <select aria-label={`${label} column`} className={`${selectClass} min-w-0 flex-1`} value={clause.column} onChange={(e) => setColumn(e.target.value)}>
          {columns.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
        <select aria-label={`${label} operator`} className={`${selectClass} min-w-0 flex-1`} value={clause.op} onChange={(e) => setOp(e.target.value as FilterOp)}>
          {filterOpsFor(column, clause.op).map((op) => (
            <option key={op} value={op}>
              {opLabel(column.type, op)}
            </option>
          ))}
        </select>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0" aria-label={`Remove ${label.charAt(0).toLowerCase()}${label.slice(1)}`} disabled={!canRemove} onClick={onRemove}>
          <Trash2Icon className="size-4" />
        </Button>
      </div>
      <FilterValueEditor column={column} op={clause.op} value={clause.value} onChange={(value) => onChange({ ...clause, value })} facets={list ? facets : undefined} />
      {!complete && <p className="text-xs text-muted-foreground">Not applied yet: choose a value</p>}
    </div>
  );
}
