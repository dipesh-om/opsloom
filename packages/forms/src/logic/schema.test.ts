import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formDefinitionSchema, unknownLogicOps } from "./schema.ts";

// The example of spec §2.13.2, verbatim.
const SPEC_EXAMPLE = {
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [
    {
      id: "s1", title: "Vendor", description: null, columns: 3, visible_if: null,
      fields: [{ key: "name", column: "name", label: "Legal name", width: "half" }],
    },
  ],
  actions: [{ id: "fill_city", operation: "mock.pincode", trigger: { on_change: ["pincode"] } }],
};

const withFields = (...fields: unknown[]) => ({ ...SPEC_EXAMPLE, sections: [{ ...SPEC_EXAMPLE.sections[0], fields }] });
const withField = (field: unknown) => withFields(field);
const ok = (def: unknown) => formDefinitionSchema.safeParse(def).success;
const messages = (def: unknown) => {
  const r = formDefinitionSchema.safeParse(def);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

describe("[forms] definition schema v3", () => {
  test("accepts the §2.13.2 example", () => assert.ok(formDefinitionSchema.safeParse(SPEC_EXAMPLE).success));
  test("rejects schema_version 2 and missing schema_version", () => {
    assert.equal(formDefinitionSchema.safeParse({ ...SPEC_EXAMPLE, schema_version: 2 }).success, false);
    const { schema_version, ...noVersion } = SPEC_EXAMPLE;
    assert.equal(schema_version, 3);
    assert.equal(formDefinitionSchema.safeParse(noVersion).success, false);
  });
  test("record_link is not a v3 type; link takes rules.table", () => {
    assert.equal(formDefinitionSchema.safeParse(withField({ key: "v", type: "record_link" })).success, false);
    assert.ok(formDefinitionSchema.safeParse(withField({ key: "v", type: "link", rules: { table: "vendors" } })).success);
    assert.equal(ok(withField({ key: "v", type: "link" })), false);
    assert.equal(ok(withField({ key: "v", type: "link", rules: { module: "vendors" } })), false);
  });
  test("field key regex and width values", () => {
    assert.equal(formDefinitionSchema.safeParse(withField({ key: "Bad", type: "text" })).success, false);
    assert.equal(formDefinitionSchema.safeParse(withField({ key: "a", type: "text", width: "quarter" })).success, false);
    assert.ok(ok(withField({ key: "a", type: "text", width: "third" })));
    assert.ok(ok(withField({ key: "a".repeat(63), type: "text" })));
    assert.equal(ok(withField({ key: "a".repeat(64), type: "text" })), false);
  });
  test("action trigger is exactly one of on_change/on_load/button", () => {
    assert.equal(formDefinitionSchema.safeParse({ ...SPEC_EXAMPLE, actions: [{ id: "x", operation: "mock.pincode", trigger: {}, inputs: {}, map: {}, on_error: "message" }] }).success, false);
    const action = (trigger: unknown) => ({ ...SPEC_EXAMPLE, actions: [{ id: "x", operation: "mock.pincode", trigger }] });
    assert.equal(ok(action({ on_change: ["a"], button: true })), false);
    assert.equal(ok(action({ on_load: false })), false);
    assert.ok(ok(action({ on_load: true })));
    assert.ok(ok(action({ button: true })));
  });
  test("settings, sections and actions get their defaults", () => {
    const r = formDefinitionSchema.parse({ schema_version: 3, sections: [{ id: "s1", fields: [{ key: "a", type: "text" }] }] });
    assert.deepEqual(r.settings, { store_at: null, submit_label: "Submit", layout: "single" });
    assert.deepEqual(r.actions, []);
    assert.deepEqual(r.sections[0], { id: "s1", title: "", description: null, columns: 1, visible_if: null, fields: [{ key: "a", type: "text" }] });
    const a = formDefinitionSchema.parse(SPEC_EXAMPLE).actions[0];
    assert.deepEqual(a, { id: "fill_city", operation: "mock.pincode", trigger: { on_change: ["pincode"] }, inputs: {}, map: {}, on_error: "message" });
  });
  test("unknown keys are rejected at every level", () => {
    assert.equal(ok({ ...SPEC_EXAMPLE, extra: 1 }), false);
    assert.equal(ok({ ...SPEC_EXAMPLE, settings: { ...SPEC_EXAMPLE.settings, theme: "dark" } }), false);
    assert.equal(ok(withField({ key: "a", type: "text", colour: "red" })), false);
    assert.equal(ok(withField({ key: "a", type: "text", rules: { module: "x" } })), false);
    const fn = { functionId: "f1", versionId: null, bindings: [] };
    assert.ok(ok(withField({ key: "t", type: "computed", rules: { function: fn } })));
    assert.equal(ok(withField({ key: "t", type: "computed", rules: { function: { ...fn, extra: 1 } } })), false);
    assert.equal(ok(withField({ key: "s", type: "select", rules: { options: [{ value: "a", color: "red" }] } })), false);
  });
  test("section columns 1–3 and layout values", () => {
    const cols = (columns: unknown) => ({ ...SPEC_EXAMPLE, sections: [{ ...SPEC_EXAMPLE.sections[0], columns }] });
    assert.ok(ok(cols(1)));
    assert.equal(ok(cols(0)), false);
    assert.equal(ok(cols(4)), false);
    assert.equal(ok({ ...SPEC_EXAMPLE, settings: { ...SPEC_EXAMPLE.settings, layout: "wizard" } }), false);
    assert.ok(ok({ ...SPEC_EXAMPLE, settings: { ...SPEC_EXAMPLE.settings, layout: "tabs" } }));
  });
  test("type may be omitted only on a column-bound field", () => {
    assert.ok(ok(withField({ key: "a", column: "a" })));
    assert.equal(ok(withField({ key: "a" })), false);
  });
  test("fields only on group; groups don't nest", () => {
    assert.equal(ok(withField({ key: "a", type: "text", fields: [] })), false);
    assert.equal(ok(withField({ key: "lines", type: "group" })), false);
    assert.ok(ok(withField({ key: "lines", type: "group", fields: [{ key: "qty", type: "number" }] })));
    assert.equal(ok(withField({ key: "lines", type: "group", fields: [{ key: "sub", type: "group", fields: [] }] })), false);
    assert.ok(messages(withField({ key: "lines", type: "group", fields: [{ key: "q", type: "text" }, { key: "q", type: "text" }] })).some((m) => m.includes("duplicate")));
  });
  test("group, display, verification and group row fields are run-local", () => {
    assert.equal(ok(withField({ key: "lines", column: "lines", type: "group", fields: [] })), false);
    assert.equal(ok(withField({ key: "ok", column: "ok", type: "verification", rules: { operation: "mock.dl_verify" } })), false);
    assert.equal(ok(withField({ key: "lines", type: "group", fields: [{ key: "qty", column: "qty" }] })), false);
  });
  test("display carries exactly one of rules.text or rules.path", () => {
    assert.ok(ok(withField({ key: "d", type: "display", rules: { text: "Hi {{form.name}}" } })));
    assert.ok(ok(withField({ key: "d", type: "display", rules: { path: "row.amount" } })));
    assert.equal(ok(withField({ key: "d", type: "display" })), false);
    assert.equal(ok(withField({ key: "d", type: "display", rules: { text: "a", path: "row.a" } })), false);
  });
  test("computed takes an expression or a function, not both", () => {
    const fn = { functionId: "f1", versionId: null, bindings: [] };
    assert.ok(ok(withField({ key: "t", type: "computed", rules: { expression: { "+": [1, 2] } } })));
    assert.ok(ok(withField({ key: "t", type: "computed", rules: { function: fn } })));
    assert.equal(ok(withField({ key: "t", type: "computed" })), false);
    assert.equal(ok(withField({ key: "t", type: "computed", rules: { expression: { "+": [1, 2] }, function: fn } })), false);
  });
  test("structural rules kept from v2", () => {
    assert.ok(messages(withField({ key: "a", type: "select" })).some((m) => m.includes("options required")));
    assert.ok(ok(withField({ key: "a", column: "a", type: "select" })), "a bound select takes the column's options");
    assert.ok(messages(withField({ key: "a", type: "verification" })).some((m) => m.includes("rules.operation")));
    assert.ok(messages(withField({ key: "a", type: "checkbox", unique: true })).some((m) => m.includes("unique")));
    assert.ok(messages(withField({ key: "a", type: "text", visible_if: { regex: ["a"] } })).some((m) => m.includes("Unknown operator")));
    assert.ok(messages(withField({ key: "a", type: "text", rules: { pattern: "(" } })).some((m) => m.includes("Invalid pattern")));
    assert.ok(messages(withFields({ key: "a", type: "text" }, { key: "a", type: "text" })).some((m) => m.includes("duplicate")));
    assert.equal(ok({ ...SPEC_EXAMPLE, actions: [{ id: "a", operation: "nodot", trigger: { button: true } }] }), false);
    const dupActions = { ...SPEC_EXAMPLE, actions: [SPEC_EXAMPLE.actions[0], SPEC_EXAMPLE.actions[0]] };
    assert.ok(messages(dupActions).some((m) => m.includes("duplicate id")));
  });
  test("option values are strings or numbers", () => {
    const sel = (value: unknown) => withField({ key: "s", type: "select", rules: { options: [{ value }] } });
    assert.ok(ok(sel("a")));
    assert.ok(ok(sel(1)));
    assert.equal(ok(sel({ x: 1 })), false);
    assert.equal(ok(sel(null)), false);
  });
  test("unknownLogicOps lists unsupported operators", () => {
    assert.deepEqual(unknownLogicOps({ and: [{ "==": [1, 1] }, { foo: [] }] }), ["foo"]);
  });
});

describe("[forms] section collapsed", () => {
  const withSection = (extra: Record<string, unknown>) => ({ ...SPEC_EXAMPLE, sections: [{ ...SPEC_EXAMPLE.sections[0], ...extra }] });
  test("accepts collapsed: true and keeps it", () => {
    const r = formDefinitionSchema.safeParse(withSection({ collapsed: true }));
    assert.ok(r.success);
    assert.equal(r.data.sections[0]!.collapsed, true);
  });
  test("rejects a collapsed that is not a boolean", () => assert.equal(ok(withSection({ collapsed: "yes" })), false));
  test("parsing adds no collapsed key when it is absent", () => {
    const r = formDefinitionSchema.safeParse(SPEC_EXAMPLE);
    assert.ok(r.success);
    assert.equal("collapsed" in r.data.sections[0]!, false);
  });
});
