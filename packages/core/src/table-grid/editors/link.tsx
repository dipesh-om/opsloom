"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { ColumnDTO, LinkRef, ListRowsResult, RowDTO } from "@wb/types";
import type { CellEditorProps } from "@wb/ui/blocks/data-grid";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@wb/ui/components/command";
import { usePlatform } from "../../platform/react";
import { tk } from "../keys";
import { useTableMeta } from "../use-table-query";
import { EditorPopover } from "./shell";

/** Server search needs at least this many characters (Track B); shorter input lists the first 50 rows. */
const MIN_SEARCH = 3;
const PICKER_LIMIT = 50;

/** Row picker for a link column: search the target table (≥ 3 characters), else its first 50 rows; commits `{id, title}`. */
export function LinkEditor({ column, onCommit, onCancel }: CellEditorProps & { column: ColumnDTO }) {
  const platform = usePlatform();
  const target = column.linkTableId ?? "";
  const meta = useTableMeta(target);
  const [text, setText] = React.useState("");
  const [term, setTerm] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setTerm(text.trim().length >= MIN_SEARCH ? text.trim() : ""), 200);
    return () => clearTimeout(t);
  }, [text]);
  const rows = useQuery({
    queryKey: tk.linkPicker(target, term),
    enabled: !!target,
    queryFn: () => platform.get<ListRowsResult>(`/v1/tables/${target}/rows`, { limit: String(PICKER_LIMIT), ...(term ? { search: term } : {}) }),
    placeholderData: (prev) => prev,
  });
  const titleKey = meta.data?.columns.find((c) => c.id === meta.data.titleColumnId)?.key;
  const titleOf = (r: RowDTO): string => {
    const v = titleKey ? r.values[titleKey] : null;
    return typeof v === "string" && v !== "" ? v : r.displayId;
  };
  const done = React.useRef(false);
  const pick = (ref: LinkRef | null) => {
    done.current = true;
    onCommit(ref, "down");
  };
  return (
    <EditorPopover
      onDismiss={() => {
        if (!done.current) onCancel();
      }}
      onEscape={onCancel}
    >
      <Command shouldFilter={false}>
        <CommandInput placeholder="Search records…" value={text} onValueChange={setText} className="h-8" />
        {/* a floor, so a side with little room overflows and the popover flips to the roomier side; the cap only applies after that */}
<CommandList className="max-h-[min(16rem,max(10rem,calc(var(--radix-popover-content-available-height)-3rem)))]">
          {rows.isError ? (
            <p className="p-3 text-sm text-muted-foreground">These records could not be loaded.</p>
          ) : (
            <CommandEmpty>{rows.isPending ? "Loading…" : "No matches"}</CommandEmpty>
          )}
          <CommandGroup>
            <CommandItem value="__clear__" onSelect={() => pick(null)} className="text-muted-foreground">
              Clear
            </CommandItem>
            {(rows.data?.rows ?? []).map((r) => (
              <CommandItem key={r.id} value={r.id} onSelect={() => pick({ id: r.id, title: titleOf(r) })}>
                <span className="truncate">{titleOf(r)}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{r.displayId}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </EditorPopover>
  );
}
