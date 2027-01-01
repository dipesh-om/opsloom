"use client";

import * as React from "react";
import { XIcon } from "lucide-react";
import type { ColumnDTO, FilterClause, FilterOp } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import { dayOfRange, filterOpsFor, isDatetimeType, normalizeClause, opLabel, popoverKindFor, valueForOp, type PopoverKind } from "./clauses";
import { ARRAY_OPS, FilterValueEditor, isCompleteValue, NO_VALUE_OPS } from "./filter-value-editor";
import { useFacetsView } from "./use-facets-view";
import type { TableViewState } from "./state";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

export { FACET_SEARCH_DELAY_MS } from "./use-facets-view";

export interface FilterPopoverProps {
  tableId: string;
  column: ColumnDTO;
  /** The column's current clause (the first one on it), if any. */
  clause: FilterClause | undefined;
  /** Every active filter and the table search (facets cascade on them; the server leaves out the column's own). */
  filters: TableViewState["filters"];
  search?: string | null;
  /** "View as" subject, passed through to the facets request. */
  viewAs?: string;
  /** Apply commits the draft (a clause), Clear removes the column's clause (null). */
  onApply(clause: FilterClause | null): void;
  /** Closes without applying (the close button); Esc and an outside click are the host popover's. */
  onClose(): void;
}

const LIST_MODES: readonly FilterOp[] = ["in", "not_in"];
/** A multi-select filters on its values, or on being empty (which has no value list). */
const MULTI_OPS: readonly FilterOp[] = ["has_any", "has_all", "has_none", "is_empty", "is_not_empty"];

interface Draft {
  op: FilterOp;
  value: unknown;
  /** text columns: the list kind (`in` over the column's values) instead of a text operator */
  picking: boolean;
}

/** "eq"/"neq" on a list column are a one-value `in`/`not_in`; the emptiness ops are "(Empty)". */
function listDraft(clause: FilterClause | undefined): { op: FilterOp; value: unknown[] } {
  if (!clause) return { op: "in", value: [] };
  const v = clause.value;
  switch (clause.op) {
    case "in":
    case "not_in":
      return { op: clause.op, value: Array.isArray(v) ? [...v] : [] };
    case "eq":
      return { op: "in", value: [v ?? null] };
    case "neq":
      return { op: "not_in", value: [v ?? null] };
    case "is_empty":
      return { op: "in", value: [null] };
    case "is_not_empty":
      return { op: "not_in", value: [null] };
    default:
      return { op: "in", value: [] };
  }
}

function initialDraft(kind: PopoverKind, col: ColumnDTO, clause: FilterClause | undefined): Draft {
  const ops = filterOpsFor(col, clause?.op);
  switch (kind) {
    case "list":
      return { ...listDraft(clause), picking: true };
    case "multi":
      if (clause && (clause.op === "is_empty" || clause.op === "is_not_empty")) return { op: clause.op, value: undefined, picking: true };
      return { op: clause && MULTI_OPS.includes(clause.op) ? clause.op : "has_any", value: clause && Array.isArray(clause.value) ? [...clause.value] : [], picking: true };
    case "checkbox":
      return { op: clause?.op === "is_false" ? "is_false" : "is_true", value: undefined, picking: false };
    case "file":
      return { op: clause?.op === "is_not_empty" ? "is_not_empty" : "is_empty", value: undefined, picking: false };
    case "text":
      if (clause && LIST_MODES.includes(clause.op)) return { ...listDraft(clause), picking: true };
      return { op: clause && ops.includes(clause.op) ? clause.op : "contains", value: clause?.value ?? "", picking: false };
    case "range":
      // a stored whole-day range reopens as "is on <day>"
      if (clause && isDatetimeType(col.type) && clause.op === "between" && Array.isArray(clause.value)) {
        const day = dayOfRange(clause.value[0], clause.value[1]);
        if (day) return { op: "eq", value: day, picking: false };
      }
      return { op: clause && ops.includes(clause.op) ? clause.op : ops.includes("between") ? "between" : ops[0]!, value: clause?.value ?? null, picking: false };
  }
}

const selectClass = `${nativeSelectClass} w-full`;

/**
 * The filter of one column, edited as a local draft: Apply commits it, Clear removes the column's clause, and the host
 * (a popover the grid keeps open until Esc, the close button or a click outside) discards it otherwise. Which controls
 * show follows the column type: a facet checklist for lists and multi-selects, operator and inputs for numbers, dates
 * and text, a choice for checkboxes and files.
 */
export function FilterPopover({ tableId, column, clause, filters, search, viewAs, onApply, onClose }: FilterPopoverProps) {
  const kind = popoverKindFor(column.type);
  const [draft, setDraft] = React.useState<Draft>(() => initialDraft(kind, column, clause));
  const listy = kind === "list" || kind === "multi" || (kind === "text" && draft.picking);
  const facetsView = useFacetsView(tableId, column, filters, search, listy, {
    viewAs,
    allowEmpty: kind !== "multi",
    selected: Array.isArray(draft.value) ? draft.value : clause && Array.isArray(clause.value) ? clause.value : undefined,
  });
  const facets = listy ? facetsView : undefined;

  const ops = filterOpsFor(column, clause?.op);
  const setOp = (op: FilterOp) => setDraft((d) => ({ ...d, op, value: valueForOp(op, d.value, d.op, column) }));
  const complete = isCompleteValue(column, draft.op, draft.value);
  const apply = () => {
    if (!complete) return;
    const c: FilterClause = { column: column.key, op: draft.op };
    if (!NO_VALUE_OPS.has(draft.op)) c.value = draft.value;
    onApply(normalizeClause(column, c));
  };

  const segmented = (options: readonly { op: FilterOp; label: string }[], label: string) => (
    <div role="radiogroup" aria-label={label} className="flex gap-1">
      {options.map((o) => (
        <button
          key={o.op}
          type="button"
          role="radio"
          aria-checked={draft.op === o.op}
          onClick={() => setOp(o.op)}
          className={cn("h-7 flex-1 rounded-md border px-2 text-xs", draft.op === o.op ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">{column.label}</span>
        <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="Close filter" onClick={onClose}>
          <XIcon className="size-4" />
        </Button>
      </div>

      {(kind === "list" || (kind === "text" && draft.picking)) && (
        <>
          {segmented(
            [
              { op: "in", label: "Include" },
              { op: "not_in", label: "Exclude" },
            ],
            "Include or exclude",
          )}
          <FilterValueEditor column={column} op={draft.op} value={draft.value} onChange={(value) => setDraft((d) => ({ ...d, value }))} facets={facets} />
          {kind === "text" && (
            <Button type="button" variant="link" size="xs" className="px-0" onClick={() => setDraft({ op: "contains", value: "", picking: false })}>
              Type a value instead
            </Button>
          )}
        </>
      )}

      {kind === "multi" && (
        <>
          <select aria-label="Operator" className={selectClass} value={draft.op} onChange={(e) => setOp(e.target.value as FilterOp)}>
            {MULTI_OPS.map((op) => (
              <option key={op} value={op}>
                {opLabel(column.type, op)}
              </option>
            ))}
          </select>
          <FilterValueEditor column={column} op={draft.op} value={draft.value} onChange={(value) => setDraft((d) => ({ ...d, value }))} facets={facets} />
        </>
      )}

      {(kind === "text" && !draft.picking) || kind === "range" ? (
        <>
          <select aria-label="Operator" className={selectClass} value={draft.op} onChange={(e) => setOp(e.target.value as FilterOp)}>
            {ops.filter((op) => kind !== "text" || !ARRAY_OPS.has(op)).map((op) => (
              <option key={op} value={op}>
                {opLabel(column.type, op)}
              </option>
            ))}
          </select>
          <FilterValueEditor column={column} op={draft.op} value={draft.value} onChange={(value) => setDraft((d) => ({ ...d, value }))} />
          {kind === "text" && ops.includes("in") && (
            <Button type="button" variant="link" size="xs" className="px-0" onClick={() => setDraft({ op: "in", value: [], picking: true })}>
              Pick from list
            </Button>
          )}
        </>
      ) : null}

      {kind === "checkbox" &&
        segmented(
          [
            { op: "is_true", label: "Checked" },
            { op: "is_false", label: "Not checked" },
          ],
          "Checked or not",
        )}
      {kind === "file" &&
        segmented(
          [
            { op: "is_empty", label: "Has no files" },
            { op: "is_not_empty", label: "Has files" },
          ],
          "Files",
        )}

      <div className="flex justify-between gap-2 border-t pt-2">
        <Button type="button" variant="ghost" size="xs" disabled={!clause} onClick={() => onApply(null)}>
          Clear
        </Button>
        <Button type="submit" size="xs" disabled={!complete}>
          Apply
        </Button>
      </div>
    </form>
  );
}
