// Shared v3 fixtures for the component helper tests (node --test).
import type { FormAction, FormDefinition, FormField } from "../logic/types.ts";

export const WS = "00000000-0000-4000-8000-000000000001";

/** A single-section schema_version 3 definition. */
export function def(fields: FormField[], actions: FormAction[] = []): FormDefinition {
  return {
    schema_version: 3,
    settings: { store_at: null, submit_label: "Submit", layout: "single" },
    sections: [{ id: "s1", title: "Main", description: null, columns: 1, visible_if: null, fields }],
    actions,
  };
}

export const groupDef = def([
  {
    key: "lines",
    type: "group",
    rules: { min_rows: 1 },
    fields: [
      { key: "code", type: "text" },
      { key: "qty", type: "number", required: true, rules: { min: 1 } },
    ],
  },
]);
