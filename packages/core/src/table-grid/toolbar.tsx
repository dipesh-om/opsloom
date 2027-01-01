"use client";

import * as React from "react";
import { toast } from "sonner";
import { ArrowDownIcon, ArrowDownUpIcon, ArrowUpIcon, DownloadIcon, Rows3Icon, SearchIcon, XIcon } from "lucide-react";
import type { ColumnDTO, SortSpec } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { Input } from "@wb/ui/components/input";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { usePlatform } from "../platform/react";
import { saveBlob } from "../files";
import { sortableType } from "./effective";
import { groupableType } from "./group";
import { addSort, moveSort, removeSortAt, setSortDir, SORT_LIMIT_HINT, MAX_SORT_KEYS, ROW_NO_HINT } from "./sorts";
import { SEARCH_DELAY_MS, SEARCH_HINT, SEARCH_MAX_CHARS, searchIntent } from "./bulk";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

export interface SearchBoxProps {
  /** The applied search (the view state's `search`). */
  value: string | null;
  /** The term to apply after the pause, or null for none. */
  onCommit(search: string | null): void;
}

/**
 * The toolbar search box. Typing is applied `SEARCH_DELAY_MS` after the last keystroke (Enter applies at once); under 3
 * characters nothing is applied and the hint shows. A search that changes from outside (Back, a saved view) replaces
 * what is typed.
 */
export function SearchBox({ value, onCommit }: SearchBoxProps) {
  const [text, setText] = React.useState(value ?? "");
  const applied = React.useRef(value ?? "");
  const commitRef = React.useRef(onCommit);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    commitRef.current = onCommit;
  });

  React.useEffect(() => {
    if ((value ?? "") !== applied.current) {
      applied.current = value ?? "";
      setText(value ?? "");
    }
  }, [value]);

  const commit = React.useCallback((t: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const intent = searchIntent(t);
    const next = intent.kind === "apply" ? intent.value : null;
    if ((next ?? "") === applied.current) return;
    applied.current = next ?? "";
    commitRef.current(next);
  }, []);

  React.useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const hint = searchIntent(text).kind === "hint";
  return (
    <div className="relative flex items-center">
      <SearchIcon className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
      <Input
        type="search"
        aria-label="Search rows"
        aria-describedby={hint ? "table-search-hint" : undefined}
        placeholder="Search rows"
        maxLength={SEARCH_MAX_CHARS}
        className="h-7 w-full pl-7 pointer-coarse:min-h-11"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (timer.current) clearTimeout(timer.current);
          const t = e.target.value;
          timer.current = setTimeout(() => commit(t), SEARCH_DELAY_MS);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(e.currentTarget.value);
        }}
      />
      {hint && (
        <span id="table-search-hint" role="note" className="absolute top-full left-0 z-20 mt-1 rounded-sm border bg-popover px-2 py-1 text-xs whitespace-nowrap text-muted-foreground shadow-md">
          {SEARCH_HINT}
        </span>
      )}
    </div>
  );
}

export interface ExportButtonProps {
  tableId: string;
  tableName: string | undefined;
  /** The query of the current view (filters, sort, search: the access-pruned effective ones). */
  params: Record<string, string>;
}

/** The export request of the current view: `run` fetches the whole filtered result through the platform client (bearer token) and saves it from a blob. */
export function useExport({ tableId, tableName, params }: ExportButtonProps) {
  const platform = usePlatform();
  const [busy, setBusy] = React.useState(false);
  const run = async () => {
    setBusy(true);
    try {
      // a row-id list (the Waiting-on-me filter) is too long for a URL: send the query as the body
      const { blob, filename } = params.rowIds ? await platform.postBlob(`/v1/tables/${tableId}/export/query`, params) : await platform.getBlob(`/v1/tables/${tableId}/export`, params);
      saveBlob(blob, filename ?? `${tableName ?? "table"}.csv`);
    } catch (err) {
      toast.error("The export failed", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/** "Export CSV": the whole filtered result as a file. `exporter` is the shared request when the toolbar also offers it in its More menu. */
export function ExportButton(props: ExportButtonProps & { exporter?: ReturnType<typeof useExport> }) {
  const own = useExport(props);
  const { busy, run } = props.exporter ?? own;
  return (
    <Button variant="outline" size="sm" disabled={busy} aria-busy={busy} onClick={() => void run()}>
      <DownloadIcon /> {busy ? "Exporting…" : "Export CSV"}
    </Button>
  );
}

export interface GroupByMenuProps {
  /** The columns the viewer can see; only the groupable ones are offered. */
  columns: ColumnDTO[];
  /** The applied grouping (the view state's `groupBy`, a column key). */
  value: string | null;
  onChange(groupBy: string | null): void;
}

/** "Group by": one column at a time (list-kind columns only), or None. */
export function GroupByMenu({ columns, value, onChange }: GroupByMenuProps) {
  const options = columns.filter((c) => groupableType(c.type));
  const current = options.find((c) => c.key === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" data-testid="group-by-menu">
          <Rows3Icon /> <span className="max-w-48 truncate" title={current ? `Group by: ${current.label}` : undefined}>{current ? `Group by: ${current.label}` : "Group by"}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuRadioGroup value={current?.key ?? ""} onValueChange={(v) => onChange(v === "" ? null : v)}>
          <DropdownMenuRadioItem value="">None</DropdownMenuRadioItem>
          {options.map((c) => (
            <DropdownMenuRadioItem key={c.key} value={c.key}>
              {c.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface SortMenuProps {
  /** The columns the viewer can see; only the sortable ones are offered. */
  columns: readonly ColumnDTO[];
  /** The applied sort keys (the view state's `sorts`), first = primary. */
  sorts: SortSpec[];
  onChange(sorts: SortSpec[]): void;
  /** The limit hint is showing (a key was refused by shift-click). */
  hint?: string | null;
}

const selectClass = nativeSelectClass;

/**
 * "Sort": the keys in order (up to 3) with a direction each; keys can be moved, flipped and removed, and a column can
 * be added. The header's shift-click edits the same list.
 */
export function SortMenu({ columns, sorts, onChange, hint }: SortMenuProps) {
  const [open, setOpen] = React.useState(false);
  // A refusal from "Add sort" only shows while the list is as it was then; closing the menu clears it.
  const [refusal, setRefusal] = React.useState<{ message: string; len: number } | null>(null);
  const rowNoLast = sorts[sorts.length - 1]?.column === "row_no";
  const byKey = new Map(columns.map((c) => [c.key, c]));
  const sortable = columns.filter((c) => sortableType(c.type) && !sorts.some((s) => s.column === c.key));
  const labelOf = (key: string) => byKey.get(key)?.label ?? key;
  const note = hint ?? (refusal && refusal.len === sorts.length ? refusal.message : null) ?? (sorts.length >= MAX_SORT_KEYS ? SORT_LIMIT_HINT : rowNoLast ? ROW_NO_HINT : null);
  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setRefusal(null); }}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" data-testid="sort-menu">
          <ArrowDownUpIcon /> Sort{sorts.length > 0 ? ` (${sorts.length})` : ""}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80" aria-label="Sort">
        <div className="space-y-2">
          {sorts.length === 0 && <p className="text-sm text-muted-foreground">Default order</p>}
          <ol aria-label="Sort keys" className="space-y-1.5">
            {sorts.map((s, i) => (
              <li key={s.column} data-testid="sort-key" className="flex items-center gap-1.5">
                <span className="w-4 text-xs text-muted-foreground">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate text-sm">{labelOf(s.column)}</span>
                <select
                  aria-label={`Sort ${i + 1} direction`}
                  className={selectClass}
                  value={s.dir}
                  onChange={(e) => onChange(setSortDir(sorts, i, e.target.value === "desc" ? "desc" : "asc"))}
                >
                  <option value="asc">Ascending</option>
                  <option value="desc">Descending</option>
                </select>
                <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Move sort ${i + 1} up`} disabled={i === 0 || s.column === "row_no"} onClick={() => onChange(moveSort(sorts, i, i - 1))}>
                  <ArrowUpIcon className="size-4" />
                </Button>
                <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Move sort ${i + 1} down`} disabled={i === sorts.length - 1 || sorts[i + 1]?.column === "row_no"} onClick={() => onChange(moveSort(sorts, i, i + 1))}>
                  <ArrowDownIcon className="size-4" />
                </Button>
                <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Remove sort ${i + 1}`} onClick={() => onChange(removeSortAt(sorts, i))}>
                  <XIcon className="size-4" />
                </Button>
              </li>
            ))}
          </ol>
          <div className="border-t pt-2">
            <select
              aria-label="Add sort"
              className={`${selectClass} w-full`}
              value=""
              disabled={sortable.length === 0 || rowNoLast}
              onChange={(e) => {
                if (!e.target.value) return;
                const r = addSort(sorts, e.target.value);
                setRefusal(r.hint ? { message: r.message ?? SORT_LIMIT_HINT, len: sorts.length } : null);
                if (!r.hint) onChange(r.sorts);
              }}
            >
              <option value="">{sorts.length >= MAX_SORT_KEYS ? "At most 3 sort keys" : "Add sort…"}</option>
              {sortable.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
            {note && (
              <p role="note" className="mt-1 text-xs text-muted-foreground">
                {note}
              </p>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
