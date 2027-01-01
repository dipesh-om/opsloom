import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checklistShortfalls, PhotoChecklistOptionsSchema } from "@wb/types";
import type { ColumnDTO, FormDefinition, FormField } from "@wb/types";
import { fieldTypeSchema, formValuesSchema, resolveDefinition } from "./columns.ts";
import { formFieldSchema } from "./schema.ts";
import { validateForm } from "./validate.ts";

const checklist = PhotoChecklistOptionsSchema.parse({
  groups: [{ id: "front", title: "Front", shots: [{ id: "bumper", label: "Front bumper" }, { id: "plate", label: "Plate" }] }],
});
const photo = (n: string) => ({ path: `ws/t/r/${n}.jpg`, name: `${n}.jpg`, size: 10, mime: "image/jpeg" });
function col(o: Partial<ColumnDTO> & { key: string }): ColumnDTO {
  return {
    id: `col_${o.key}`, tableId: "tbl", label: o.key, type: "text", position: 0, required: false, unique: false,
    defaultValue: null, options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null,
    linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false, ...o,
  };
}
const photos = col({ key: "photos", type: "photo_checklist", options: { checklist } });
const def = (fields: unknown[]): FormDefinition => ({
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "", description: null, columns: 1, visible_if: null, fields: fields as FormField[] }],
  actions: [],
});
const panel = { key: "history", type: "panel", rules: { source: { kind: "view", view: "history" } } };

describe("[forms] panel", () => {
  test("panel is never in values or the input schema", async () => {
    const d = def([{ key: "note", type: "text" }, panel]);
    assert.equal(fieldTypeSchema(panel as FormField), null);
    assert.deepEqual(Object.keys((formValuesSchema(d) as { properties: object }).properties), ["note"]);
    const r = await validateForm(d, { note: "ok", history: "tampered" }, {});
    assert.deepEqual(r.errors, {});
    assert.deepEqual(r.values, { note: "ok" });
  });
  test("a panel needs a source, and a source belongs to a panel only", () => {
    assert.equal(formFieldSchema.safeParse(panel).success, true);
    assert.equal(formFieldSchema.safeParse({ key: "history", type: "panel" }).success, false);
    assert.equal(formFieldSchema.safeParse({ key: "n", type: "text", rules: { source: { kind: "view", view: "history" } } }).success, false);
    assert.equal(formFieldSchema.safeParse({ key: "history", type: "panel", column: "asset", rules: panel.rules }).success, false);
  });
});

describe("[forms] photo_checklist", () => {
  test("binds only to a photo_checklist column", () => {
    const bound = resolveDefinition(def([{ key: "photos", column: "photos" }]), [photos]);
    assert.equal(bound.sections[0].fields[0].type, "photo_checklist");
    const wrong = resolveDefinition(def([{ key: "name", column: "name" }]), [col({ key: "name" })]);
    assert.equal(wrong.sections[0].fields[0].type, "text");
  });
  test("groups and shots come from the column, never the form", () => {
    const d = resolveDefinition(def([{ key: "photos", column: "photos", rules: { checklist: { groups: [] } } }]), [photos]);
    assert.deepEqual((d.sections[0].fields[0].rules as { checklist: unknown }).checklist, checklist);
  });
  test("a required photo_checklist field means complete", async () => {
    const d = resolveDefinition(def([{ key: "photos", column: "photos", required: true }]), [photos]);
    const partial = { shots: { bumper: { photos: [photo("a")] } } };
    const r = await validateForm(d, { photos: partial }, {});
    assert.equal(r.errors.photos, "Plate: 1 more photo needed (or mark N/A)");
    assert.deepEqual(checklistShortfalls(checklist, partial), ["Plate: 1 more photo needed (or mark N/A)"]);
    const done = { shots: { bumper: { photos: [photo("a")] }, plate: { photos: [photo("b")] } } };
    const ok = await validateForm(d, { photos: done }, {});
    assert.deepEqual(ok.errors, {});
    assert.deepEqual(ok.values.photos, done);
  });
  test("an optional photo_checklist field accepts a partial value and an empty one", async () => {
    const d = resolveDefinition(def([{ key: "photos", column: "photos" }]), [photos]);
    assert.deepEqual((await validateForm(d, { photos: { shots: { bumper: { photos: [photo("a")] } } } }, {})).errors, {});
    assert.deepEqual((await validateForm(d, { photos: null }, {})).errors, {});
  });
});
