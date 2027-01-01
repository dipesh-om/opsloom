import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { columnTypeSchema, FieldTypeEnum, validate } from "@wb/types";
import type { ColumnDTO, FormDefinition, FormField } from "@wb/types";
import {
  autoFormDefinition,
  BINDABLE_COLUMN_TYPES,
  FIELD_TYPE_FOR_COLUMN,
  FIELD_TYPES,
  fieldTypeSchema,
  formValuesSchema,
  planFormWrites,
  resolveDefinition,
} from "./columns.ts";
import type { ParsedFormField } from "./schema.ts";

// Local helpers: a definition over one section, a column with neutral defaults.
function def(fields: ParsedFormField[], storeAt: string | null = null): FormDefinition {
  return {
    schema_version: 3,
    settings: { store_at: storeAt, submit_label: "Submit", layout: "single" },
    sections: [{ id: "s1", title: "", description: null, columns: 1, visible_if: null, fields: fields as FormField[] }],
    actions: [],
  };
}
const defWithStoreAt = (storeAt: string, fields: ParsedFormField[]) => def(fields, storeAt);
function col(o: Partial<ColumnDTO> & { key: string }): ColumnDTO {
  return {
    id: `col_${o.key}`, tableId: "tbl", label: o.key, type: "text", position: 0, required: false, unique: false,
    defaultValue: null, options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null,
    linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false, ...o,
  };
}
const field0 = (d: FormDefinition) => d.sections[0].fields[0];

describe("[forms] field type ↔ column type", () => {
  test("bindable map", () => assert.deepEqual(FIELD_TYPE_FOR_COLUMN, {
    text: "text", long_text: "textarea", email: "email", phone: "phone", url: "url", number: "number", currency: "currency",
    date: "date", datetime: "datetime", single_select: "select", multi_select: "multiselect", checkbox: "checkbox",
    file: "file", member: "member", link: "link", location: "location", photo_checklist: "photo_checklist" }));
  test("status and system columns never bind", () => {
    for (const t of ["status", "auto_number", "created_at", "updated_at", "created_by", "updated_by"] as const) assert.equal(BINDABLE_COLUMN_TYPES.includes(t as never), false);
  });
  test("BINDABLE_COLUMN_TYPES are exactly the mapped column types", () =>
    assert.deepEqual([...BINDABLE_COLUMN_TYPES].sort(), Object.keys(FIELD_TYPE_FOR_COLUMN).sort()));
  test("FIELD_TYPES are the 22 v3 field types of @wb/types", () => {
    assert.equal(FIELD_TYPES.length, 22);
    assert.deepEqual([...FIELD_TYPES], FieldTypeEnum.options);
    assert.equal(FIELD_TYPES.includes("record_link" as never), false);
  });
});

describe("[forms] column binding", () => {
  test("a bound field's default falls back to the column's default value", () => {
    const cols = [col({ key: "qty", type: "number", defaultValue: 1 }), col({ key: "note", defaultValue: null })];
    const d = resolveDefinition(def([{ key: "qty", column: "qty" }, { key: "note", column: "note" }, { key: "q2", column: "qty", default: 5 }]), cols);
    assert.equal(d.sections[0].fields[0].default, 1);
    assert.equal("default" in d.sections[0].fields[1], false);
    assert.equal(d.sections[0].fields[2].default, 5);
  });
  test("bound field inherits type, label, required, rules and options", () => {
    const d = resolveDefinition(def([{ key: "amount", column: "amount" }]), [col({ key: "amount", type: "currency", label: "Amount", required: true, rules: { min: 1 } })]);
    const f = d.sections[0].fields[0];
    assert.equal(f.type, "currency"); assert.equal(f.label, "Amount"); assert.equal(f.required, true); assert.equal(f.rules?.min, 1);
  });
  test("field option subset is kept (tightening)", () => {
    const d = resolveDefinition(def([{ key: "s", column: "s", rules: { options: [{ value: "a" }] } }]), [col({ key: "s", type: "single_select", options: { choices: [{ value: "a", label: "A" }, { value: "b", label: "B" }] } })]);
    assert.deepEqual(d.sections[0].fields[0].rules?.options, [{ value: "a" }]);
  });
  test("bound link takes rules.table from the column's linkTableId; a field table is kept", () => {
    const d = resolveDefinition(def([{ key: "v", column: "v" }, { key: "w", column: "w", rules: { table: "t_mine" } }]), [col({ key: "v", type: "link", linkTableId: "t_vendors" }), col({ key: "w", type: "link", linkTableId: "t_other" })]);
    assert.equal(d.sections[0].fields[0].type, "link"); assert.equal(d.sections[0].fields[0].rules?.table, "t_vendors");
    assert.equal(d.sections[0].fields[1].rules?.table, "t_mine");
  });
  test("access hidden → invisible, read → read_only", () => {
    const d = resolveDefinition(def([{ key: "a", column: "a" }, { key: "b", column: "b" }]), [col({ key: "a" }), col({ key: "b" })], { a: "hidden", b: "read" });
    assert.equal(d.sections[0].fields[0].visible_if, false); assert.equal(d.sections[0].fields[1].read_only, true);
  });
  test("label defaults to the column label; a field label wins", () => {
    const d = resolveDefinition(def([{ key: "a", column: "a" }, { key: "b", column: "b", label: "Mine" }]), [col({ key: "a", label: "Col A" }), col({ key: "b", label: "Col B" })]);
    assert.equal(d.sections[0].fields[0].label, "Col A"); assert.equal(d.sections[0].fields[1].label, "Mine");
  });
  test("column options become field options (without colors) when the field lists none", () => {
    const d = resolveDefinition(def([{ key: "s", column: "s" }]), [col({ key: "s", type: "multi_select", options: { choices: [{ value: "a", label: "A", color: "red" }] } })]);
    assert.equal(field0(d).type, "multiselect");
    assert.deepEqual(field0(d).rules?.options, [{ value: "a", label: "A" }]);
  });
  test("column rules map to field rules", () => {
    const text = resolveDefinition(def([{ key: "t", column: "t" }]), [col({ key: "t", rules: { minLength: 2, maxLength: 9, pattern: "^[A-Z]", patternMessage: "Start with a capital" } })]);
    assert.deepEqual(field0(text).rules, { min_length: 2, max_length: 9, pattern: "^[A-Z]", pattern_message: "Start with a capital" });
    const num = resolveDefinition(def([{ key: "n", column: "n" }]), [col({ key: "n", type: "number", rules: { min: 0, max: 10, integer: true } })]);
    assert.deepEqual(field0(num).rules, { min: 0, max: 10, integer: true });
  });
  test("field rules win over column rules (tightening is checked at publish)", () => {
    const d = resolveDefinition(def([{ key: "t", column: "t", rules: { max_length: 5 } }]), [col({ key: "t", rules: { minLength: 1, maxLength: 9 } })]);
    assert.deepEqual(field0(d).rules, { min_length: 1, max_length: 5 });
  });
  test("unique comes from the column", () => {
    const d = resolveDefinition(def([{ key: "a", column: "a" }, { key: "b", column: "b" }]), [col({ key: "a", unique: true }), col({ key: "b" })]);
    assert.equal(d.sections[0].fields[0].unique, true); assert.equal(d.sections[0].fields[1].unique, undefined);
  });
  test("required is column OR field", () => {
    const d = resolveDefinition(def([{ key: "a", column: "a", required: true }, { key: "b", column: "b" }, { key: "c", column: "c", required: false }]), [col({ key: "a" }), col({ key: "b" }), col({ key: "c", required: true })]);
    assert.deepEqual(d.sections[0].fields.map((f) => f.required ?? false), [true, false, true]);
  });
  test("an explicit field type and a computed type are kept", () => {
    const d = resolveDefinition(def([{ key: "c", column: "c", type: "computed", rules: { expression: { var: "form.x" } } }]), [col({ key: "c", type: "number" })]);
    assert.equal(field0(d).type, "computed");
  });
  test("missing, deleted, status and system columns leave the field run-local (checkDefinition reports it)", () => {
    const fields: ParsedFormField[] = [{ key: "gone", column: "gone" }, { key: "del", column: "del", type: "text" }, { key: "stage", column: "stage" }, { key: "no", column: "row_no" }];
    const d = resolveDefinition(def(fields), [col({ key: "del", deletedAt: "2026-09-01T00:00:00Z" }), col({ key: "stage", type: "status" }), col({ key: "row_no", type: "auto_number", isSystem: true })], { stage: "read" });
    assert.deepEqual(d.sections[0].fields, [{ key: "gone" }, { key: "del", type: "text" }, { key: "stage" }, { key: "no" }]);
    assert.deepEqual(planFormWrites(d, { del: "x" }, { mode: "edit" }), { row: {}, run: { del: "x" } });
  });
  test("group row fields are never bound (groups are run-local)", () => {
    const d = resolveDefinition(def([{ key: "lines", type: "group", fields: [{ key: "qty", column: "qty" }] }]), [col({ key: "qty", type: "number", label: "Qty" })]);
    assert.deepEqual(field0(d).fields, [{ key: "qty", column: "qty" }]);
  });
  test("run-local fields and the rest of the definition pass through", () => {
    const src = def([{ key: "note", type: "text" }], "approval");
    const d = resolveDefinition(src, [col({ key: "note", label: "Column note" })]);
    assert.deepEqual(d, src);
  });
});

describe("[forms] auto form and types", () => {
  test("auto form skips status, system and hidden columns", () => {
    const d = autoFormDefinition({ name: "Vendors", columns: [col({ key: "name" }), col({ key: "stage", type: "status" }), col({ key: "row_no", type: "auto_number", isSystem: true }), col({ key: "x", hidden: true })] });
    assert.deepEqual(d.sections[0].fields.map((f) => f.column), ["name"]);
  });
  test("auto form: position order, types from the map, deleted columns skipped, schema_version 3", () => {
    const d = autoFormDefinition({ name: "Vendors", columns: [
      col({ key: "amount", type: "currency", position: 2 }), col({ key: "name", position: 0 }),
      col({ key: "old", position: 1, deletedAt: "2026-09-01T00:00:00Z" }), col({ key: "created_at", type: "created_at", position: 3 }),
    ] });
    assert.equal(d.schema_version, 3);
    assert.equal(d.sections.length, 1);
    assert.deepEqual(d.sections[0].fields.map((f) => [f.key, f.type, f.column]), [["name", "text", "name"], ["amount", "currency", "amount"]]);
  });
  test("formValuesSchema: group is list<object>, verification is object", () => {
    const s = formValuesSchema(def([{ key: "lines", type: "group", fields: [{ key: "qty", type: "number" }] }, { key: "ok", type: "verification", rules: { operation: "mock.dl_verify" } }]));
    assert.equal(s.properties!.lines["x-wb-type"], "list"); assert.equal(s.properties!.ok["x-wb-type"], "object");
    assert.equal(s.properties!.lines.items?.properties?.qty["x-wb-type"], "number");
    assert.deepEqual(Object.keys(s.properties!.ok.properties ?? {}), ["call_id", "ok", "at"]);
  });
  test("formValuesSchema excludes display fields; object over field keys", () => {
    const s = formValuesSchema(def([{ key: "hello", type: "display", rules: { text: "Hi" } }, { key: "name", type: "text", required: true }]));
    assert.equal(s["x-wb-type"], "object");
    assert.deepEqual(Object.keys(s.properties!), ["name"]);
    assert.deepEqual(s.required, ["name"]);
  });
  test("fieldTypeSchema of a resolved bound field is the column's type", () => {
    const cols = [
      col({ key: "s", type: "single_select", required: true, options: { choices: [{ value: "a", label: "A" }, { value: "b", label: "B" }] } }),
      col({ key: "t", type: "text", rules: { minLength: 2, pattern: "^x" } }),
      col({ key: "n", type: "number", rules: { min: 0, integer: true } }),
      col({ key: "e", type: "email" }), col({ key: "m", type: "multi_select", options: { choices: [{ value: "a", label: "A" }] } }),
      col({ key: "f", type: "file" }), col({ key: "c", type: "checkbox" }),
    ];
    const d = resolveDefinition(def(cols.map((c) => ({ key: c.key, column: c.key }))), cols);
    d.sections[0].fields.forEach((f, i) => assert.deepEqual(fieldTypeSchema(f), columnTypeSchema(cols[i]), f.key));
  });
  test("fieldTypeSchema with the column keeps column-only details (link target, precision)", () => {
    const link = col({ key: "v", type: "link", linkTableId: "tbl_vendors" });
    const cur = col({ key: "amt", type: "currency", options: { precision: 3 } });
    const d = resolveDefinition(def([{ key: "v", column: "v" }, { key: "amt", column: "amt" }]), [link, cur]);
    assert.deepEqual(fieldTypeSchema(d.sections[0].fields[0], link), columnTypeSchema(link));
    assert.deepEqual(fieldTypeSchema(d.sections[0].fields[1], cur), columnTypeSchema(cur));
  });
  test("fieldTypeSchema of a field tightening its column", () => {
    const c = col({ key: "t", rules: { maxLength: 9 } });
    const s = fieldTypeSchema({ key: "t", type: "text", column: "t", required: true, rules: { max_length: 5 } }, c);
    assert.deepEqual(s, { type: "string", "x-wb-type": "text", maxLength: 5 });
  });
  test("numeric run-local options validate against their own schema", () => {
    const s = fieldTypeSchema({ key: "k", type: "select", required: true, rules: { options: [{ value: 1 }, { value: "b" }] } })!;
    assert.equal(validate(s, 1).ok, true); assert.equal(validate(s, "b").ok, true); assert.equal(validate(s, 2).ok, false);
    const m = fieldTypeSchema({ key: "k", type: "multiselect", rules: { options: [{ value: 1 }] } })!;
    assert.equal(validate(m, [1]).ok, true); assert.equal(validate(m, null).ok, true);
  });
  test("fieldTypeSchema of a bound options_by field with its column is the options_by union", () => {
    const c = col({ key: "s", type: "single_select", options: { choices: [{ value: "a", label: "A" }, { value: "b", label: "B" }, { value: "c", label: "C" }] } });
    const f: FormField = { key: "s", type: "select", column: "s", rules: { options_by: { field: "p", map: { x: [{ value: "a" }], y: [{ value: "b" }] } } } };
    const s = fieldTypeSchema(f, c)!;
    assert.deepEqual(s["x-wb-options"], ["a", "b"]); assert.deepEqual(s.enum, ["a", "b", null]);
  });
  test("fieldTypeSchema of a bound computed field is its column's type", () => {
    const c = col({ key: "total", type: "number" });
    assert.deepEqual(fieldTypeSchema({ key: "total", type: "computed", column: "total", rules: { expression: 1 } }, c), columnTypeSchema(c));
  });
  test("run-local types per field type", () => {
    const t = (f: Omit<FormField, "key">) => fieldTypeSchema({ key: "k", ...f } as FormField)!;
    assert.deepEqual(t({ type: "text", rules: { min_length: 1 } }), { type: ["string", "null"], "x-wb-type": "text", minLength: 1 });
    assert.deepEqual(t({ type: "textarea" }), { type: ["string", "null"], "x-wb-type": "long_text" });
    assert.deepEqual(t({ type: "number", required: true, rules: { min: 1, max: 5, integer: true } }), { type: "number", "x-wb-type": "number", minimum: 1, maximum: 5, multipleOf: 1 });
    assert.deepEqual(t({ type: "select", required: true, rules: { options: [{ value: "a" }, { value: 2 }] } }), { type: ["string", "number"], "x-wb-type": "select", "x-wb-options": ["a", "2"], enum: ["a", 2] });
    assert.deepEqual(t({ type: "select", rules: { options: [{ value: 1 }] } }).type, ["number", "null"]);
    assert.deepEqual(t({ type: "select", rules: { options_by: { field: "p", map: { x: [{ value: "a" }], y: [{ value: "b" }, { value: "a" }] } } } })["x-wb-options"], ["a", "b"]);
    const sourced = t({ type: "select", rules: { options_source: { operation: "mock.vendors" } } });
    assert.equal(sourced["x-wb-type"], "select"); assert.equal(sourced.enum, undefined); assert.equal(sourced["x-wb-options"], undefined);
    const multi = t({ type: "multiselect", rules: { options: [{ value: "a" }] } });
    assert.equal(multi["x-wb-type"], "multi_select"); assert.deepEqual(multi.items?.enum, ["a"]);
    assert.deepEqual(t({ type: "checkbox" }), { type: ["boolean", "null"], "x-wb-type": "boolean" });
    assert.deepEqual(t({ type: "date" }), { type: ["string", "null"], "x-wb-type": "date", format: "date" });
    assert.deepEqual(t({ type: "datetime" }), { type: ["string", "null"], "x-wb-type": "datetime", format: "date-time" });
    assert.deepEqual(t({ type: "member" }), { type: ["string", "null"], "x-wb-type": "member", format: "uuid" });
    const members = t({ type: "member", rules: { multiple: true } });
    assert.equal(members["x-wb-type"], "list"); assert.equal(members.items?.["x-wb-type"], "member"); assert.equal(members.items?.type, "string");
    assert.deepEqual(t({ type: "link", rules: { table: "vendors" } }), { type: ["string", "null"], "x-wb-type": "link", format: "uuid", "x-wb-table": "vendors" });
    const links = t({ type: "link", rules: { table: "vendors", multiple: true } });
    assert.equal(links["x-wb-type"], "list"); assert.equal(links.items?.["x-wb-table"], "vendors");
    const file = t({ type: "file" });
    assert.equal(file["x-wb-type"], "file"); assert.equal(file.items?.["x-wb-type"], "object");
    const group = t({ type: "group", required: true, fields: [{ key: "qty", type: "number", required: true }, { key: "note", type: "display", rules: { text: "x" } }] });
    assert.deepEqual(group, { type: "array", "x-wb-type": "list", items: { type: "object", "x-wb-type": "object", properties: { qty: { type: "number", "x-wb-type": "number" } }, required: ["qty"], additionalProperties: false } });
    const verification = t({ type: "verification", rules: { operation: "mock.dl_verify" } });
    assert.deepEqual(verification.type, ["object", "null"]); assert.deepEqual(verification.required, ["call_id", "ok"]);
    assert.equal(fieldTypeSchema({ key: "k", type: "display", rules: { text: "x" } }), null);
  });
});

describe("[forms] planFormWrites", () => {
  test("bound → row, run-local → run under store_at", () =>
    assert.deepEqual(planFormWrites(defWithStoreAt("approval", [{ key: "amount", column: "amount" }, { key: "note", type: "text" }]), { amount: 5, note: "ok" }, { mode: "create" }),
      { row: { amount: 5 }, run: { approval: { note: "ok" } } }));
  test("edit mode writes null for an emptied bound field, never for read-only or computed", () =>
    assert.deepEqual(planFormWrites(def([{ key: "a", column: "a" }, { key: "b", column: "b", read_only: true }, { key: "c", column: "c", type: "computed" }]), {}, { mode: "edit" }).row, { a: null }));
  test("edit mode never writes a field that was read-only at submit time; create mode does", () => {
    const d = def([{ key: "tier", column: "tier", read_only_if: { "==": [{ var: "form.locked" }, true] } }]);
    assert.deepEqual(planFormWrites(d, { tier: "basic" }, { mode: "edit", readOnly: ["tier"] }).row, {});
    assert.deepEqual(planFormWrites(d, { tier: "basic" }, { mode: "create", readOnly: ["tier"] }).row, { tier: "basic" });
    assert.deepEqual(planFormWrites(d, { tier: "gold" }, { mode: "edit" }).row, { tier: "gold" });
  });
  test("store_at null puts run values at the top level; row keyed by column key", () =>
    assert.deepEqual(planFormWrites(def([{ key: "legal", column: "name" }, { key: "note", type: "text" }]), { legal: "Acme", note: "ok", junk: 1 }, { mode: "create" }),
      { row: { name: "Acme" }, run: { note: "ok" } }));
  test("create mode omits bound fields without a value", () =>
    assert.deepEqual(planFormWrites(def([{ key: "a", column: "a" }]), {}, { mode: "create" }), { row: {}, run: {} }));
  test("read-only and computed bound values are never written, even when present", () =>
    assert.deepEqual(planFormWrites(def([{ key: "b", column: "b", read_only: true }, { key: "c", column: "c", type: "computed" }]), { b: 1, c: 2 }, { mode: "edit" }).row, {}));
  test("edit mode: statically invisible fields are neither written nor nulled; hidden fields are written only with a value", () => {
    const d = def([{ key: "inv", column: "inv", visible_if: false }, { key: "cond", column: "cond", visible_if: { "==": [{ var: "form.x" }, 1] } }, { key: "h", column: "h", hidden: true }, { key: "h2", column: "h2", hidden: true }]);
    assert.deepEqual(planFormWrites(d, { inv: 1, h2: "v" }, { mode: "edit" }).row, { h2: "v" });
  });
  test("edit mode: fields of a statically hidden section are not nulled", () => {
    const d = def([{ key: "a", column: "a" }]);
    d.sections[0].visible_if = { var: "form.show" };
    assert.deepEqual(planFormWrites(d, {}, { mode: "edit" }).row, {});
  });
  test("an explicit null is written as null; display fields and run-local fields without a value are skipped", () =>
    assert.deepEqual(planFormWrites(def([{ key: "a", column: "a" }, { key: "d", type: "display", rules: { text: "x" } }, { key: "n", type: "text" }]), { a: null, d: "x" }, { mode: "create" }),
      { row: { a: null }, run: {} }));
});
