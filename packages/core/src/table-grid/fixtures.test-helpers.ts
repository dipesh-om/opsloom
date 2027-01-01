// Shared fixtures for the table-grid pure-helper tests (not a test file itself: no `.test.ts` suffix).
import type { ColumnDTO, ColumnType, MyAccessDTO } from "@wb/types";

export function col(key: string, type: ColumnType, label: string, position: number, extra: Partial<ColumnDTO> = {}): ColumnDTO {
  return {
    id: `col-${key}`,
    tableId: "t1",
    key,
    label,
    type,
    position,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
    rules: {},
    width: null,
    hidden: false,
    isSystem: false,
    linkTableId: null,
    linkOnDelete: null,
    statusWorkflowId: null,
    deletedAt: null,
    indexStatus: "ready",
    calc: null,
    calcStatus: null,
    calcHiddenOverride: false,
    ...extra,
  };
}

export const stage = col("stage", "single_select", "Stage", 0, {
  options: {
    choices: [
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta" },
      { value: "c", label: "Gamma" },
    ],
  },
});
export const due = col("due", "date", "Due", 1);
export const at = col("at", "datetime", "At", 9);
export const amount = col("amount", "number", "Amount", 2);
export const notes = col("notes", "long_text", "Notes", 3);
export const vendor = col("vendor", "link", "Vendor", 4, { linkTableId: "t2" });
export const paid = col("paid", "checkbox", "Paid", 5);
export const tags = col("tags", "multi_select", "Tags", 6);
export const title = col("title", "text", "Title", 7);
export const old = col("old", "text", "Old", 8, { deletedAt: "2026-09-01T00:00:00Z" });

export const cols: ColumnDTO[] = [stage, due, amount, notes, vendor, paid, tags, title, old];

export const acc: MyAccessDTO = {
  tableId: "t1",
  actions: ["view", "edit"],
  columns: {},
  transitions: {},
  startable: [],
  canManage: false,
  scoped: {},
};

const optionLabels = new Map((stage.options.choices ?? []).map((c) => [c.value, c.label]));
export const lab = (v: unknown): string => (typeof v === "string" && optionLabels.get(v)) || String(v);
