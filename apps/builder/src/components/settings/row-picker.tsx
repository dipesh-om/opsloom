"use client";

// A searchable picker over the rows of a table-sourced attribute: shows each row's label column, stores the row id
// (a string for `select`, a list for `multi_select`). The id is only ever a tooltip. A stored id that no longer
// resolves shows "Unknown (archived, removed or not visible to you)" and stays removable.
import * as React from "react";
import { XIcon } from "lucide-react";
import { Badge } from "@wb/ui/components/badge";
import { CommandGroup, CommandItem } from "@wb/ui/components/command";
import { Combobox } from "@wb/ui/blocks/combobox";
import { CLEAR_ITEM_VALUE, filterPickerRows, idsOfValue, labelOfId, nextSelection } from "./attribute-sources";
import { useRowLabels } from "./use-row-labels";

const PICKER_LIMIT = 50;

export function RowPicker({
  source,
  multi,
  value,
  onChange,
  disabled,
  id,
  label,
  invalid,
}: {
  source: { table: string; labelColumn: string };
  multi: boolean;
  value: unknown;
  /** undefined = unset; a string (single) or string[] (multi). */
  onChange: (value: string | string[] | undefined) => void;
  disabled?: boolean;
  id?: string;
  label: string;
  invalid?: boolean;
}) {
  const selected = idsOfValue(value);
  const { labels, isPending, failed, truncated } = useRowLabels(source.table, source.labelColumn);
  const [query, setQuery] = React.useState("");
  const rows = filterPickerRows(labels ?? new Map(), query, PICKER_LIMIT);
  const matching = filterPickerRows(labels ?? new Map(), query, Number.MAX_SAFE_INTEGER).length;
  const valueId = React.useId();
  const labelId = `${id ?? valueId}-label`;

  // single-select: the Combobox closes itself after a pick
  const pick = (rowId: string) => onChange(nextSelection(selected, rowId, multi));

  return (
    <Combobox
      id={id}
      compact
      multiple={multi}
      itemStyle="checkbox"
      disabled={disabled}
      invalid={invalid}
      aria-labelledby={`${labelId} ${valueId}`}
      options={rows.map(({ id: rowId, label: text }) => ({ key: rowId, label: text, title: rowId }))}
      selected={selected}
      onToggle={pick}
      onSearch={setQuery}
      query={query}
      onOpenChange={(o) => { if (!o) setQuery(""); }}
      searchPlaceholder="Search..."
      emptyText={isPending ? "Loading..." : "No records."}
      accessory={<span id={labelId} className="sr-only">{label}</span>}
      placeholder={<span id={valueId} data-testid="row-picker-value">{isPending ? "Loading..." : "Not set"}</span>}
      renderValue={() => (
        <span id={valueId} className="flex min-w-0 flex-wrap gap-1" data-testid="row-picker-value">
          {labels === undefined ? (
            <span className="text-muted-foreground">Loading...</span>
          ) : (
            selected.map((x) => {
              const l = labelOfId(labels, x);
              return (
                <Badge key={x} variant={l.known ? "secondary" : "destructive"} className="rounded-sm px-1.5 font-normal" title={l.title}>
                  {l.text}
                  {multi && !disabled && (
                    <span
                      role="button"
                      tabIndex={0}
                      aria-label={`Remove ${l.text}`}
                      className="ml-1 inline-flex cursor-pointer items-center"
                      onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        pick(x);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.stopPropagation();
                          e.preventDefault();
                          pick(x);
                        }
                      }}
                    >
                      <XIcon className="size-3" />
                    </span>
                  )}
                </Badge>
              );
            })
          )}
        </span>
      )}
      before={failed ? <div className="px-2 py-1.5 text-xs text-destructive">Could not load names</div> : null}
      after={
        <>
          {matching > rows.length && <div className="px-2 py-1.5 text-xs text-muted-foreground">Showing {rows.length} of {matching}. Type to narrow.</div>}
          {truncated && <div className="px-2 py-1.5 text-xs text-muted-foreground">Only the first 5000 records are listed.</div>}
          {selected.length > 0 && (
            <CommandGroup>
              <CommandItem value={CLEAR_ITEM_VALUE} onSelect={() => onChange(undefined)}>
                Clear
              </CommandItem>
            </CommandGroup>
          )}
        </>
      }
    />
  );
}
