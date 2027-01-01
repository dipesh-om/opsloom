import * as React from "react";
import type { ColumnDTO, MemberDTO, RowDTO } from "@wb/types";
import type { GridEditor } from "@wb/ui/blocks/data-grid";
import { DateTimeEditor } from "./datetime";
import { FileEditor } from "./file";
import { LinkEditor } from "./link";
import { LocationEditor } from "./location";
import { LongTextEditor } from "./long-text";
import { MultiSelectEditor } from "./multi-select";
import { NumberEditor } from "./number";

export { isEditableType } from "../editable";

export interface EditorEnv {
  tableId: string;
  members: readonly MemberDTO[] | undefined;
}

/** The inline editor of one cell (`null` when the type has none). Built per row: file and link editors need the row. */
export function editorFor(col: ColumnDTO, row: RowDTO, env: EditorEnv): GridEditor | null {
  switch (col.type) {
    case "text":
    case "email":
    case "url":
    case "phone":
      return { kind: "text" };
    case "number":
    case "currency":
      return { kind: "custom", typeToReplace: true, render: (p) => <NumberEditor {...p} /> };
    case "date":
      return { kind: "date" };
    case "checkbox":
      return { kind: "checkbox" };
    case "single_select":
      return { kind: "select", options: (col.options.choices ?? []).filter((c) => !c.archived || c.value === row.values[col.key]).map((c) => ({ value: c.value, label: c.label })) };
    case "member":
      return {
        kind: "member",
        options: (env.members ?? [])
          .filter((m) => m.status === "active")
          .map((m) => ({ value: m.userId, label: m.fullName || m.email, keywords: [m.email] })),
      };
    case "long_text":
      return { kind: "custom", render: (p) => <LongTextEditor {...p} /> };
    case "datetime":
      return { kind: "custom", render: (p) => <DateTimeEditor {...p} /> };
    case "multi_select":
      return { kind: "custom", render: (p) => <MultiSelectEditor {...p} options={(col.options.choices ?? []).filter((c) => !c.archived || (Array.isArray(p.value) && p.value.includes(c.value)))} /> };
    case "link":
      return col.linkTableId ? { kind: "custom", render: (p) => <LinkEditor {...p} column={col} /> } : null;
    case "file":
      return { kind: "custom", render: (p) => <FileEditor {...p} tableId={env.tableId} rowId={row.id} column={col} /> };
    case "location":
      return { kind: "custom", render: (p) => <LocationEditor {...p} /> };
    default:
      return null;
  }
}
