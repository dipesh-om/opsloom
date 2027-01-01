import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FormDefinition } from "@wb/types";
import { formInputFields, inputConditionPaths } from "./form-fields.ts";

const def = {
  schema_version: 3,
  settings: { store_at: null, submit_label: "Go", layout: "single" },
  actions: [],
  sections: [
    {
      id: "s1",
      title: "S",
      description: null,
      columns: 1,
      visible_if: null,
      fields: [
        { key: "amount", type: "number", label: "Amount" },
        { key: "reason", type: "text" },
        { key: "vendor_name", type: "text", column: "vendor" },
        { key: "extra", type: "text" },
      ],
    },
  ],
} as unknown as FormDefinition;

describe("[builder-ui] form input fields", () => {
  test("a field goes to the column with its key (or its own column); the rest are run-local", () =>
    assert.deepEqual(
      formInputFields(def, ["amount", "vendor"], { extra: { run: "notes" } }).map((f) => [f.key, f.target, f.to]),
      [
        ["amount", "column", "amount"],
        ["reason", "run", "reason"],
        ["vendor_name", "column", "vendor"],
        ["extra", "run", "notes"],
      ],
    ));

  test("an explicit mapping into a column wins over the default", () =>
    assert.deepEqual(formInputFields(def, ["amount"], { reason: { column: "amount" } }).find((f) => f.key === "reason"), {
      key: "reason",
      label: "reason",
      target: "column",
      to: "amount",
    }));

  test("input.* condition paths list the form's fields", () =>
    assert.deepEqual(inputConditionPaths(def), [
      { path: "input.amount", label: "Amount" },
      { path: "input.reason", label: "reason" },
      { path: "input.vendor_name", label: "vendor_name" },
      { path: "input.extra", label: "extra" },
    ]));

  test("no form, no input paths", () => assert.deepEqual(inputConditionPaths(null), []));
});

describe("[builder-ui] withMapping", () => {
  test("sets a target, and drops one equal to the field's default", async () => {
    const { withMapping } = await import("./form-fields.ts");
    assert.deepEqual(withMapping({}, "a", { run: "x" }, { column: "a" }), { a: { run: "x" } });
    assert.deepEqual(withMapping({ a: { run: "x" }, b: { column: "b" } }, "a", { column: "a" }, { column: "a" }), { b: { column: "b" } });
  });
});
