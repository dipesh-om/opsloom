// Pure helpers of new rows: the synthetic row an unsaved draft is shown as, and the request body of the create.
import type { ColumnDTO, RowDTO } from "@wb/types";
import { isEmptyValue, toWire } from "./cell-save.ts";

/** The row label of a draft in the grid (it has no display id yet). */
export const DRAFT_ROW_LABEL = "New row";

/** An unsaved row as the grid and the editors see a row. `id` is the uuidv7 the row will be created with. */
export function draftRowOf(id: string, values: Record<string, unknown>, now: Date = new Date()): RowDTO {
  const iso = now.toISOString();
  return {
    id,
    rowNo: 0,
    displayId: DRAFT_ROW_LABEL,
    version: 0,
    createdAt: iso,
    createdBy: null,
    updatedAt: iso,
    updatedBy: null,
    archivedAt: null,
    values: values as RowDTO["values"],
    ruleIssues: [],
  };
}

/** The `values` of `POST /v1/tables/:id/rows`: only what was entered, links as row ids. Keys that name no column are dropped. */
export function toCreateValues(columns: readonly Pick<ColumnDTO, "key" | "type">[], values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of columns) {
    const v = values[col.key];
    if (!isEmptyValue(v)) out[col.key] = toWire(col, v);
  }
  return out;
}

/** True when at least one column holds a value (a draft with nothing entered is never created). */
export function hasAnyValue(columns: readonly Pick<ColumnDTO, "key">[], values: Record<string, unknown>): boolean {
  return columns.some((c) => !isEmptyValue(values[c.key]));
}

/** Keys whose value in `after` differs from `before` (a value committed on the draft while its create was in flight). */
export function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null));
}
