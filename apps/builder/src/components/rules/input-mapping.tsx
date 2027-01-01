"use client";

// The input mapping of a calculated column or row check: one line per input, its source (the same-name column, another
// column with its type, a constant, or nothing) and the type hint from `mappingRows`.
import * as React from "react";
import type { RuleInputSource } from "@wb/types";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";
import { columnTypeText, statusBlocks, typeText, type MappingColumn, type MappingRow } from "./input-mapping.ts";

const SELECT = "h-8 w-full rounded-md border bg-background px-2 text-sm disabled:opacity-60";

const valueOf = (r: MappingRow): string => {
  if (!r.source) return "";
  if (r.auto) return "auto";
  if ("const" in r.source) return "const";
  if ("column" in r.source && !("link" in r.source)) return `col:${r.source.column}`;
  return "other";
};

/** A constant as typed: JSON when it parses (numbers, true, null, lists), else the text itself. */
function constOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
const constText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v) ?? "");

export function InputMapping({
  id,
  rows,
  columns,
  onChange,
  disabled,
  error,
  emptyText = "This rule has no inputs.",
}: {
  id: string;
  rows: MappingRow[];
  columns: readonly MappingColumn[];
  /** `null` removes the explicit source: the input then reads the same-name column, if there is one. */
  onChange: (input: string, source: RuleInputSource | null) => void;
  disabled?: boolean;
  error?: string;
  emptyText?: string;
}) {
  return (
    <div className="space-y-2" data-testid="input-mapping">
      {rows.length === 0 ? <p className="text-xs text-muted-foreground">{emptyText}</p> : null}
      {rows.map((r) => (
        <MappingLine key={r.input} id={`${id}-${r.input}`} row={r} columns={columns} onChange={(s) => onChange(r.input, s)} disabled={disabled} />
      ))}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

function MappingLine({ id, row, columns, onChange, disabled }: { id: string; row: MappingRow; columns: readonly MappingColumn[]; onChange: (s: RuleInputSource | null) => void; disabled?: boolean }) {
  const same = columns.find((c) => c.key === row.input);
  const value = valueOf(row);
  const [text, setText] = React.useState(() => (row.source && "const" in row.source ? constText(row.source.const) : ""));
  const bad = statusBlocks(row.status);
  return (
    <div className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] items-start gap-2" data-testid="input-mapping-row" data-input={row.input} data-status={row.status}>
      <label htmlFor={id} className="pt-1.5 text-sm">
        <span className="font-mono">{row.input}</span>{" "}
        <span className="text-xs text-muted-foreground">
          {row.type === "any" ? "" : `${typeText(row.type)}${row.required ? "" : ", optional"}`}
        </span>
      </label>
      <div className="space-y-1">
        <select
          id={id}
          className={cn(SELECT, bad && "border-destructive")}
          value={value}
          disabled={disabled}
          aria-invalid={bad || undefined}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "" || v === "auto") onChange(null);
            else if (v === "const") onChange({ const: constOf(text) });
            else if (v.startsWith("col:")) onChange({ column: v.slice(4) });
          }}
        >
          {same ? <option value="auto">Same name: {same.label} ({columnTypeText(same)})</option> : <option value="">Not mapped</option>}
          {columns.map((c) => (
            <option key={c.key} value={`col:${c.key}`}>
              {c.label} ({c.key}, {columnTypeText(c)})
            </option>
          ))}
          <option value="const">A fixed value...</option>
          {value === "other" ? <option value="other">Another source (kept as it is)</option> : null}
          {value.startsWith("col:") && !columns.some((c) => `col:${c.key}` === value) ? <option value={value}>{value.slice(4)} (a column you can&apos;t see)</option> : null}
        </select>
        {value === "const" ? (
          <Input
            aria-label={`Value of ${row.input}`}
            className="h-8 font-mono text-sm"
            value={text}
            disabled={disabled}
            placeholder="15, true or text"
            onChange={(e) => {
              setText(e.target.value);
              onChange({ const: constOf(e.target.value) });
            }}
          />
        ) : null}
        {row.hint ? <p className={cn("text-xs", bad ? "text-destructive" : "text-muted-foreground")}>{row.hint}</p> : null}
      </div>
    </div>
  );
}
