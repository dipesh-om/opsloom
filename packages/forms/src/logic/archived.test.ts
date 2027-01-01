import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SelectOptionSchema } from "@wb/types";
import { pickableOptions } from "./evaluate.ts";
import { validateForm } from "./validate.ts";
import { autoFormDefinition, resolveDefinition } from "./columns.ts";
import type { FormDefinition, FormField } from "./types.ts";

const opts = [
  { value: "a", label: "A" },
  { value: "b", label: "B", archived: true },
  { value: "c", label: "C" },
];

describe("[forms] retired choices (CE-O7 G2)", () => {
  test("the choice schema keeps `archived`", () => {
    assert.deepEqual(SelectOptionSchema.parse({ value: "x", label: "X", archived: true }), { value: "x", label: "X", archived: true });
    assert.equal(SelectOptionSchema.safeParse({ value: "x", label: "X", archived: "yes" }).success, false);
  });

  test("archived choices are hidden from new picks", () => {
    assert.deepEqual(pickableOptions(opts, null).map((o) => o.value), ["a", "c"]);
    assert.deepEqual(pickableOptions(opts, "a").map((o) => o.value), ["a", "c"]);
  });

  test("an archived choice a field already holds stays visible, single and multiple", () => {
    assert.deepEqual(pickableOptions(opts, "b").map((o) => o.value), ["a", "b", "c"]);
    assert.deepEqual(pickableOptions(opts, ["b", "a"]).map((o) => o.value), ["a", "b", "c"]);
  });

  test("an archived choice stays a valid value (old rows, unchanged edits)", async () => {
    const f = { key: "k", type: "select", label: "K", rules: { options: opts } } as unknown as FormField;
    const def = { schema_version: 3, settings: {}, sections: [{ id: "s", fields: [f] }] } as unknown as FormDefinition;
    const r = await validateForm(def, { k: "b" }, {});
    assert.deepEqual(r.errors, {});
    assert.equal(r.values.k, "b");
  });

  test("a bound column's archived flag reaches the form field options", () => {
    const columns = [{ id: "c", tableId: "t", key: "k", label: "K", type: "single_select", position: 0, required: false, unique: false, defaultValue: null, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false, options: { choices: [{ value: "a", label: "A" }, { value: "b", label: "B", archived: true }] } }] as never;
    const form = resolveDefinition(autoFormDefinition({ name: "T", columns }), columns);
    const rules = form.sections[0]!.fields[0]!.rules as { options: { value: string; archived?: boolean }[] };
    assert.deepEqual(rules.options.map((o) => o.archived ?? false), [false, true]);
  });
});
