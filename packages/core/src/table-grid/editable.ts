import type { ColumnDTO, RowDTO } from "@wb/types";

/** Column types a user can edit inline. `status` and the system types never are. */
const EDITABLE: ReadonlySet<string> = new Set([
  "text", "long_text", "email", "url", "phone", "number", "currency", "date", "datetime", "checkbox",
  "single_select", "multi_select", "member", "link", "file", "location",
]);

export const isEditableType = (col: Pick<ColumnDTO, "type" | "isSystem">): boolean => !col.isSystem && EDITABLE.has(col.type);

/** The row's workflow state locks this column for the reader (`RowDTO.locked`, from the row list and detail reads). */
export const lockedByState = (row: Pick<RowDTO, "locked">, columnKey: string): boolean => row.locked?.includes(columnKey) === true;

/**
 * Whether one cell of an editable column opens its editor: a new (draft) row while it can still be created, any other
 * row only when the reader may edit the table and the row's state does not lock the column.
 */
export function cellEditable(
  row: Pick<RowDTO, "locked">,
  columnKey: string,
  o: { draft: boolean; canCreate: boolean; creating: boolean; canEditTable: boolean },
): boolean {
  if (o.draft) return o.canCreate && !o.creating;
  return o.canEditTable && !lockedByState(row, columnKey);
}
