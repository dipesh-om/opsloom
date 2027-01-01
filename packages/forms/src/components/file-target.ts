import type { FormField } from "../logic/types.ts";

/**
 * Where a form's file fields upload to: the table, the row id and a way to find a bound field's column id. The host
 * provides it (`FormRenderer`'s `files` prop). `rowId` is the id of the row being edited, or the uuid v7 a new row will be
 * created with (made before upload, so the server can record each upload for it). `persisted` is true only when that row
 * exists, which is when its files can be downloaded.
 */
export type FormFiles = {
  tableId: string;
  rowId: string;
  persisted: boolean;
  /** The signed-in user: keeps photos picked on this device private to them. Without it photo checklists do not keep photos on the device. */
  userId?: string;
  columnIdOf(columnKey: string): string | undefined;
};

export type FileTarget = { tableId: string; rowId: string; columnId: string; persisted: boolean };

/** The upload target of one file field, or null when it cannot upload (no host target, or the field is not bound to a file column). */
export function fileTarget(files: FormFiles | null | undefined, field: Pick<FormField, "column">): FileTarget | null {
  if (!files || field.column === undefined) return null;
  const columnId = files.columnIdOf(field.column);
  return columnId ? { tableId: files.tableId, rowId: files.rowId, columnId, persisted: files.persisted } : null;
}
