import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO } from "@wb/types";
import { resolvePublishedDefinition } from "./resolve-form.ts";

const column = {
  id: "c1", tableId: "t1", key: "dp_type", label: "DP type", type: "single_select", position: 0, required: true, unique: false,
  defaultValue: null, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null,
  statusWorkflowId: null, deletedAt: null, indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false,
  options: { choices: [{ label: "Individual", value: "individual" }, { label: "Vendor", value: "vendor" }] },
} as unknown as ColumnDTO;

const definition = {
  schema_version: 3,
  settings: {},
  sections: [{ id: "placement", title: "Placement", columns: 1, fields: [{ key: "dp_type", type: "select", column: "dp_type" }] }],
};

describe("[forms] ops resolves a published form against the table's columns", () => {
  test("a bound select takes its options, label and required flag from the column", () => {
    const resolved = resolvePublishedDefinition({ definition } as never, [column]);
    const field = (resolved as unknown as { sections: { fields: Record<string, unknown>[] }[] }).sections[0]!.fields[0]!;
    assert.deepEqual((field.rules as { options: unknown[] }).options, [{ value: "individual", label: "Individual" }, { value: "vendor", label: "Vendor" }]);
    assert.equal(field.label, "DP type");
    assert.equal(field.required, true);
  });
});
