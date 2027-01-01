"use client";

import { Controller, useFieldArray } from "react-hook-form";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { isRequired, overlayFields, browserPasses as passes } from "../../logic/evaluate";
import { fieldRules, type FormField } from "../../logic/types";
import { FieldWidget } from "./dispatch";
import { fieldId } from "./shared";
import type { FieldWidgetProps } from "../types";

/**
 * group: repeatable rows rendered as a compact table. Rows are an RHF field array; each cell is its own
 * Controller named `<path>.<row>.<key>`, which is also the validator's error path. Row conditions and templates see
 * `item` = the row with read-only, read_only_if and computed values overlaid (as the validator does).
 */
export function GroupField(props: FieldWidgetProps) {
  const { field, value, mode, path, errors, scope, id, control } = props;
  const rowFields = field.fields ?? [];
  const canEdit = mode === "edit" && !field.read_only;
  const { fields: rows, append, remove } = useFieldArray({ control, name: path as never });
  const values = Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
  const maxRows = fieldRules(field).max_rows;

  return (
    <div className="space-y-1.5" id={mode === "read" ? id : undefined}>
      <div className="overflow-x-auto rounded-md border">
        <Table className="text-sm">
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              {rowFields.map((sub) => (
                <TableHead key={sub.key} className="h-8 px-2 text-xs">
                  {sub.label ?? sub.key}
                  {canEdit && sub.required && <span className="text-destructive">*</span>}
                </TableHead>
              ))}
              {canEdit && <TableHead className="size-8 px-1" />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r, i) => {
              const raw = values[i] ?? {};
              const overlay = overlayFields(rowFields, raw, scope, "item");
              const rowScope = { ...(scope as Record<string, unknown>), item: overlay.input };
              return (
                <TableRow key={r.id} className="hover:bg-transparent">
                  {rowFields.map((sub) => (
                    <TableCell key={sub.key} className="px-1.5 py-1 align-top">
                      <GroupCell
                        {...props}
                        sub={sub}
                        rowIndex={i}
                        rowScope={rowScope}
                        readOnly={!!sub.read_only || sub.type === "computed" || overlay.readOnly.has(sub.key)}
                        overlaid={overlay.input[sub.key]}
                      />
                    </TableCell>
                  ))}
                  {canEdit && (
                    <TableCell className="w-8 px-1 py-1 align-top">
                      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove row ${i + 1}`} onClick={() => remove(i)}>
                        <Trash2Icon className="text-muted-foreground" />
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
            {rows.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={rowFields.length + (canEdit ? 1 : 0)} className="px-2 py-3 text-center text-muted-foreground">
                  No rows
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {canEdit && (maxRows === undefined || rows.length < maxRows) && (
        <Button id={id} type="button" variant="outline" size="sm" onClick={() => append({} as never)}>
          <PlusIcon />
          Add row
        </Button>
      )}
    </div>
  );
}

function GroupCell({
  sub,
  rowIndex,
  rowScope,
  path,
  errors,
  mode,
  workspaceId,
  members,
  control,
  readOnly,
  overlaid,
}: FieldWidgetProps & { sub: FormField; rowIndex: number; rowScope: Record<string, unknown>; readOnly: boolean; overlaid: unknown }) {
  if (!passes(sub.visible_if, rowScope)) return null;
  const cellPath = `${path}.${rowIndex}.${sub.key}`;
  const cellError = errors[cellPath];
  return (
    <div className="min-w-28 space-y-1">
      <Controller
        control={control}
        name={cellPath}
        render={({ field: rhf }) => (
          <FieldWidget
            field={readOnly && !sub.read_only ? { ...sub, read_only: true } : sub}
            // Read-only and computed cells show the overlaid value (prefill/default/expression), not the input.
            value={readOnly ? overlaid : rhf.value}
            onChange={rhf.onChange}
            onBlur={rhf.onBlur}
            error={cellError}
            required={isRequired(sub, rowScope)}
            mode={mode}
            workspaceId={workspaceId}
            members={members}
            path={cellPath}
            errors={errors}
            scope={rowScope}
            id={fieldId(cellPath)}
            describedBy={mode === "edit" && cellError ? `${fieldId(cellPath)}-error` : undefined}
            control={control}
          />
        )}
      />
      {mode === "edit" && cellError && <p id={`${fieldId(cellPath)}-error`} role="alert" className="text-xs text-destructive">{cellError}</p>}
    </div>
  );
}
