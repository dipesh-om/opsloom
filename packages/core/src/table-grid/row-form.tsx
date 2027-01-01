"use client";

import * as React from "react";
import { LockIcon } from "lucide-react";
import { COLUMN_TYPES } from "@wb/types";
import type { CellValue, ColumnDTO, EffectiveAccess, FileRef, LinkRef, MemberDTO, TableDTO } from "@wb/types";
import { CellEditor } from "@wb/ui/blocks/data-grid";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import type { CreateErrors } from "./cell-save";
import { formatCurrency, formatDate, formatDateTime } from "../format";
import { draftRowOf, hasAnyValue, toCreateValues } from "./draft";
import { editorFor, isEditableType } from "./editors";

export interface FormColumn {
  col: ColumnDTO;
  /** Visible but not editable for this viewer (`read` level). */
  disabled: boolean;
}

/** The auto form's fields: every enterable, non-hidden column in position order; `read` columns are disabled. */
export function formColumns(table: Pick<TableDTO, "columns">, access: Pick<EffectiveAccess, "columns">): FormColumn[] {
  return table.columns
    .filter((c) => c.deletedAt === null && isEditableType(c) && access.columns[c.key] !== "hidden")
    .sort((a, b) => a.position - b.position)
    .map((col) => ({ col, disabled: access.columns[col.key] !== "edit" }));
}

/** A value as plain text, for the field's face (a form field is a button: no links or chips inside it). */
export function plainText(col: ColumnDTO, value: unknown, members: readonly MemberDTO[] | undefined): string {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return "";
  const choice = (v: string) => col.options.choices?.find((c) => c.value === v)?.label ?? v;
  switch (col.type) {
    case "single_select":
      return choice(String(value));
    case "multi_select":
      return (value as string[]).map(choice).join(", ");
    case "member": {
      const m = members?.find((x) => x.userId === value);
      return m ? m.fullName || m.email : String(value).slice(0, 8);
    }
    case "link":
      return (value as LinkRef).title || (value as LinkRef).id.slice(0, 8);
    case "file":
      return (value as FileRef[]).map((f) => f.name).join(", ");
    case "photo_checklist":
      return COLUMN_TYPES.get("photo_checklist").format(col, value as CellValue);
    case "location":
      return COLUMN_TYPES.get("location").format(col, value as CellValue);
    case "date":
      return formatDate(String(value));
    case "datetime":
      return formatDateTime(String(value));
    case "currency":
      return formatCurrency(Number(value), col.options.currency, col.options.precision);
    default:
      return String(value);
  }
}

export interface RowFormProps {
  table: Pick<TableDTO, "columns">;
  tableId: string;
  access: Pick<EffectiveAccess, "columns">;
  /** The id the row will be created with (a uuidv7): file uploads target it before the row exists. */
  rowId: string;
  members: readonly MemberDTO[] | undefined;
  initial?: Record<string, unknown>;
  /** Called with the wire values (entered fields only) when Create is pressed. */
  onSubmit(values: Record<string, unknown>): void | Promise<void>;
  onCancel?(): void;
  /** Server errors of the last submit: per field key, plus a form-level message. */
  errors?: CreateErrors | null;
  pending?: boolean;
  submitLabel?: string;
  /** An editor opened or closed (the drawer must not close on Escape while one is open). */
  onEditingChange?(editing: boolean): void;
}

/**
 * The auto form of a new row: one field per enterable column, each a button showing the value that opens the same
 * editor the grid cell uses (so every column type is enterable here exactly as it is inline). Nothing is sent until
 * Create; errors from the server appear under their fields and what was typed stays.
 */
export function RowForm({ table, tableId, access, rowId, members, initial, onSubmit, onCancel, errors, pending, submitLabel = "Create row", onEditingChange }: RowFormProps) {
  const fields = React.useMemo(() => formColumns(table, access), [table, access]);
  const [values, setValues] = React.useState<Record<string, unknown>>(initial ?? {});
  const [editing, setEditing] = React.useState<string | null>(null);
  const editingRef = React.useRef<string | null>(null);
  const buttons = React.useRef(new Map<string, HTMLButtonElement>());
  const setEditingKey = React.useCallback(
    (key: string | null) => {
      const prev = editingRef.current;
      editingRef.current = key;
      setEditing(key);
      // an editor closed by Enter or Escape unmounts the focused input: put the keyboard back on the field's button
      // (not when the user moved to another control: focus is then on the thing they chose)
      if (key === null && prev) requestAnimationFrame(() => {
        const a = document.activeElement;
        // focus that fell to the page or to the dialog itself (not to another control the user chose) comes back here
        if (!a || a === document.body || a.getAttribute("role") === "dialog" || !a.matches("input,textarea,select,button,[contenteditable=true]")) buttons.current.get(prev)?.focus();
      });
      onEditingChange?.(key !== null);
    },
    [onEditingChange],
  );
  React.useEffect(() => () => onEditingChange?.(false), [onEditingChange]);

  const env = React.useMemo(() => ({ tableId, members }), [tableId, members]);
  const draft = React.useMemo(() => draftRowOf(rowId, values), [rowId, values]);
  const shown = new Set(fields.map((f) => f.col.key));
  const unplaced = Object.entries(errors?.fields ?? {}).filter(([k]) => !shown.has(k));
  const canSubmit = !pending && hasAnyValue(fields.map((f) => f.col), values);

  const submit = () => {
    if (pending) return;
    void onSubmit(toCreateValues(fields.map((f) => f.col), values));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        {(errors?.message || unplaced.length > 0) && (
          <div role="alert" className="rounded-md border border-destructive/50 bg-destructive/5 p-2 text-sm text-destructive">
            {errors?.message && <p>{errors.message}</p>}
            {unplaced.map(([k, m]) => (
              <p key={k}>
                {k}: {m}
              </p>
            ))}
          </div>
        )}
        {fields.map(({ col, disabled }) => {
          const value = values[col.key] ?? null;
          const error = errors?.fields[col.key];
          const labelId = `rowform-${col.key}-label`;
          const errorId = `rowform-${col.key}-error`;
          const set = (v: unknown) => setValues((all) => ({ ...all, [col.key]: v }));
          return (
            <div key={col.key} className="space-y-1">
              <div id={labelId} className="flex items-center gap-1 text-sm font-medium">
                {col.label}
                {col.required && <span className="text-xs font-normal text-muted-foreground">required</span>}
                {disabled && <LockIcon className="size-3 opacity-60" aria-label="Read-only for your role" />}
              </div>
              {col.type === "checkbox" ? (
                <label
                  data-column={col.key}
                  data-value={JSON.stringify(value) ?? "null"}
                  className={cn("flex h-8 items-center gap-2 rounded-md border px-3 text-sm", error && "border-destructive", disabled && "opacity-60")}
                >
                  <input type="checkbox" aria-labelledby={labelId} aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined} checked={value === true} disabled={disabled || pending} onChange={(e) => set(e.target.checked)} />
                  {value === true ? "Yes" : "No"}
                </label>
              ) : (
                <div
                  data-column={col.key}
                  data-value={JSON.stringify(value) ?? "null"}
                  data-error={error}
                  className={cn("relative h-8 rounded-md border", error && "border-destructive", disabled && "opacity-60")}
                >
                  <button
                    type="button"
                    ref={(el) => {
                      if (el) buttons.current.set(col.key, el);
                      else buttons.current.delete(col.key);
                    }}
                    aria-labelledby={labelId}
                    aria-describedby={error ? errorId : undefined}
                    disabled={disabled || pending}
                    className="absolute inset-0 truncate rounded-md px-3 text-left text-sm enabled:hover:bg-muted disabled:cursor-not-allowed"
                    onClick={() => setEditingKey(col.key)}
                  >
                    {plainText(col, value, members)}
                  </button>
                  {editing === col.key &&
                    (() => {
                      const editor = editorFor(col, draft, env);
                      return editor ? (
                        <CellEditor
                          editor={editor}
                          value={value}
                          onCommit={(v) => {
                            set(v);
                            setEditingKey(null);
                          }}
                          onCancel={() => setEditingKey(null)}
                        />
                      ) : null;
                    })()}
                </div>
              )}
              {error && (
                <p id={errorId} data-error-for={col.key} className="text-xs text-destructive">
                  {error}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        {onCancel && (
          <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
        )}
        <Button type="button" onClick={submit} disabled={!canSubmit}>
          {pending ? "Creating…" : submitLabel}
        </Button>
      </div>
    </div>
  );
}
