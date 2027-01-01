"use client";

import * as React from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { ColumnDTO, MappingTarget, TypeSchema } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { mappingFrom, type MappingRow } from "./pipeline-forms";

type Row = { uid: number; field: string; kind: "column" | "run"; value: string };
/** Unfinished rows by `heldKey`, kept above unmounts (see TemplateRowsEditor). */
const heldRows = new Map<string, Row[]>();
let nextUid = 1;

const rowsOf = (m: Record<string, MappingTarget>): Row[] =>
  Object.entries(m).map(([field, t]) => ("column" in t ? { uid: nextUid++, field, kind: "column" as const, value: t.column } : { uid: nextUid++, field, kind: "run" as const, value: t.run }));
const asMapping = (r: Row): MappingRow => ({ field: r.field, target: r.kind === "column" ? { column: r.value } : { run: r.value } });
const blank = (r: Row) => r.field.trim() === "" && r.value === "";

/**
 * Maps named outputs (a function's result fields, a connector response's fields) to columns of `table` or to run
 * variables. Only a complete, consistent mapping is passed to `onChange`; rows with a problem show it and hold the
 * change back, and a row with nothing filled in yet is ignored. `errors` are messages from the server per output.
 */
export function MappingPicker({
  table,
  runVariables,
  value,
  onChange,
  onValidity,
  disabled,
  outputs = [],
  errors = {},
  label = "Output",
  heldKey,
}: {
  table: { columns: Pick<ColumnDTO, "key" | "label" | "type" | "isSystem" | "statusWorkflowId" | "deletedAt">[] } | null;
  runVariables: TypeSchema | null;
  value: Record<string, MappingTarget>;
  onChange: (value: Record<string, MappingTarget>) => void;
  /** Called on every edit: false while a row is incomplete or clashes (its change is held back, so the parent can say "Not saved"). */
  onValidity?: (valid: boolean) => void;
  disabled?: boolean;
  /** Known output names, offered as suggestions. */
  outputs?: string[];
  errors?: Record<string, string[]>;
  /** Accessible-name prefix of the row controls. */
  label?: string;
  /** Unique per picker: unfinished rows are kept under it while invalid and shown again after a remount. */
  heldKey?: string;
}) {
  const [rows, setRows] = React.useState<Row[]>(() => (heldKey ? heldRows.get(heldKey) : undefined) ?? rowsOf(value));
  const validity = React.useRef(onValidity);
  React.useEffect(() => {
    validity.current = onValidity;
  });
  React.useEffect(() => {
    const report = validity.current;
    report?.(mappingFrom(rows.filter((r) => !blank(r)).map(asMapping)).ok);
    return () => report?.(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const listId = React.useId();
  const runListId = React.useId();
  const columns = (table?.columns ?? []).filter((c) => !c.deletedAt && !c.isSystem && !c.statusWorkflowId && c.type !== "code_sequence");
  const runKeys = Object.keys(runVariables?.properties ?? {});

  const edit = (next: Row[]) => {
    setRows(next);
    const filled = next.filter((r) => !blank(r));
    const built = mappingFrom(filled.map(asMapping));
    if (heldKey) {
      if (built.ok) heldRows.delete(heldKey);
      else heldRows.set(heldKey, next);
    }
    onValidity?.(built.ok);
    if (built.ok) onChange(built.value);
  };
  const patch = (uid: number, p: Partial<Row>) => edit(rows.map((r) => (r.uid === uid ? { ...r, ...p } : r)));
  const filled = rows.filter((r) => !blank(r));
  const built = mappingFrom(filled.map(asMapping));
  const problem = (r: Row): string | undefined => {
    const n = filled.indexOf(r);
    return n >= 0 && !built.ok ? built.errors[n] : undefined;
  };

  return (
    <div className="space-y-2" data-testid="mapping-picker">
      <datalist id={listId}>
        {outputs.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
      <datalist id={runListId}>
        {runKeys.map((k) => (
          <option key={k} value={k} />
        ))}
      </datalist>
      {rows.map((r) => {
        const server = errors[r.field] ?? [];
        const options = columns.map((c) => ({ key: c.key, name: `${c.label} (${c.type})` }));
        // A target that no longer exists (deleted column) stays visible so it can be changed.
        if (r.kind === "column" && r.value !== "" && !options.some((o) => o.key === r.value)) options.push({ key: r.value, name: `${r.value} (missing)` });
        return (
          <div key={r.uid} data-testid="mapping-row" className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Input aria-label={`${label} name`} list={listId} className="h-8 flex-1 font-mono text-xs" placeholder="output" disabled={disabled} value={r.field} onChange={(e) => patch(r.uid, { field: e.target.value })} />
              <span className="text-xs text-muted-foreground">→</span>
              <Select value={r.kind} disabled={disabled} onValueChange={(v) => patch(r.uid, { kind: v as Row["kind"], value: "" })}>
                <SelectTrigger size="sm" className="w-28" aria-label={`${label} target kind`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="column">Column</SelectItem>
                  <SelectItem value="run">Run variable</SelectItem>
                </SelectContent>
              </Select>
              {r.kind === "column" ? (
                <Select value={r.value} disabled={disabled} onValueChange={(v) => patch(r.uid, { value: v })}>
                  <SelectTrigger size="sm" className="w-40" aria-label={`${label} target`}>
                    <SelectValue placeholder="Pick a column" />
                  </SelectTrigger>
                  <SelectContent>
                    {options.map((o) => (
                      <SelectItem key={o.key} value={o.key}>
                        {o.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input aria-label={`${label} target`} list={runListId} className="h-8 w-40 font-mono text-xs" placeholder="variable or path" disabled={disabled} value={r.value} onChange={(e) => patch(r.uid, { value: e.target.value })} />
              )}
              <Button type="button" size="icon-xs" variant="ghost" aria-label={`Remove ${label.toLowerCase()} ${r.field || "row"}`} disabled={disabled} onClick={() => edit(rows.filter((x) => x.uid !== r.uid))}>
                <Trash2Icon />
              </Button>
            </div>
            {problem(r) && <p className="text-xs text-destructive">{problem(r)}</p>}
            {server.map((m) => (
              <p key={m} data-testid="mapping-issue" role="alert" className="text-xs text-destructive">
                {m}
              </p>
            ))}
          </div>
        );
      })}
      <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => edit([...rows, { uid: nextUid++, field: "", kind: "column", value: "" }])}>
        <PlusIcon />
        Add mapping
      </Button>
    </div>
  );
}
