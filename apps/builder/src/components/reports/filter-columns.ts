// The filter builder works on `ColumnDTO`s; a report's filters name `ColumnRef`s (`hub.name`, `state.key`). One synthetic
// column per ref: the real column's type and options with the ref as its key.
import type { ColumnDTO } from "@wb/types";
import type { ReportDefinition } from "@/lib/reports-dto";
import { refOptions, type TableMeta } from "./definition-model";

const STATE_TYPES: Record<string, ColumnDTO["type"]> = { "state.key": "text", "state.day": "date", "state.seconds": "number" };

export function filterColumns(def: ReportDefinition, metas: readonly TableMeta[]): ColumnDTO[] {
  return refOptions(def, metas)
    .filter((o) => o.dto || o.ref in STATE_TYPES)
    .map((o, i) => {
      const base = o.dto;
      const type = (base?.type ?? STATE_TYPES[o.ref]) as ColumnDTO["type"];
      return {
        id: base?.id ?? `state-${i}`,
        tableId: base?.tableId ?? "",
        key: o.ref,
        label: o.group === "Time in state" || !o.ref.includes(".") ? o.label : `${o.ref.split(".")[0]} · ${o.label}`,
        type,
        position: i,
        required: false,
        unique: false,
        defaultValue: null,
        options: base?.options ?? {},
        rules: base?.rules ?? {},
        width: null,
        hidden: false,
        isSystem: base?.isSystem ?? true,
        linkTableId: base?.linkTableId ?? null,
        linkOnDelete: null,
        statusWorkflowId: null,
        deletedAt: null,
        indexStatus: "ready",
        calc: null,
        calcStatus: null,
        calcHiddenOverride: false,
      } as ColumnDTO;
    });
}
