import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FormDefinition, FormField } from "@wb/types";
import { perRowFields } from "./bulk-capable.ts";

const def = (fields: unknown[]): FormDefinition => ({
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "", description: null, columns: 1, visible_if: null, fields: fields as FormField[] }],
  actions: [],
});

describe("[forms] perRowFields", () => {
  test("a form of plain fields has none", () => {
    assert.deepEqual(perRowFields(def([{ key: "note", type: "text" }, { key: "when", type: "date" }, { key: "who", type: "member" }])), []);
  });
  test("file, photo_checklist, location, verification and computed are per-row", () => {
    const d = def(["file", "photo_checklist", "location", "verification", "computed"].map((type) => ({ key: `f_${type}`, type })));
    assert.deepEqual(perRowFields(d), ["f_file", "f_photo_checklist", "f_location", "f_verification", "f_computed"]);
  });
  test("a per-row field inside a group is found", () => {
    assert.deepEqual(perRowFields(def([{ key: "g", type: "group", fields: [{ key: "a", type: "text" }, { key: "pic", type: "file" }] }])), ["pic"]);
  });
});
