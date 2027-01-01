import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isAssignable } from "@wb/types";
import type { ColumnDTO } from "@wb/types";
import { checkDefinition, MAX_PATTERN_LENGTH, unsafePattern } from "./check.ts";
import type { DefinitionCheckContext } from "./check.ts";

const FN = "11111111-1111-4111-8111-111111111111";
const F0 = "sections.0.fields.0";

function col(o: Partial<ColumnDTO> & { key: string }): ColumnDTO {
  return {
    id: `id_${o.key}`, tableId: "t1", label: o.key, type: "text", position: 0, required: false, unique: false,
    defaultValue: null, options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null,
    linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false, ...o,
  };
}

// The real isAssignable (packages/types) and a fake that refuses everything.
const real: DefinitionCheckContext["isAssignable"] = isAssignable;
const never: DefinitionCheckContext["isAssignable"] = () => ({ ok: false, issues: [] });

function ctx(o: Partial<DefinitionCheckContext> = {}): DefinitionCheckContext {
  return {
    columns: [col({ key: "name" }), col({ key: "n", type: "number" })],
    tableIds: new Set(["vendors"]),
    operations: new Map([
      ["mock.pincode", { readOnly: true }],
      ["mock.create_vendor", { readOnly: false }],
      ["mock.dl_verify", { readOnly: true }],
    ]),
    functions: new Map([[FN, { published: true }]]),
    isAssignable: real,
    ...o,
  };
}

const defOf = (fields: unknown[], extra: Record<string, unknown> = {}) => ({
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "S", description: null, columns: 1, visible_if: null, fields }],
  actions: [],
  ...extra,
});
const withField = (f: unknown) => defOf([f]);
const VALID = defOf([{ key: "name", column: "name", label: "Legal name" }, { key: "note", type: "text" }], {
  actions: [{ id: "fill", operation: "mock.pincode", trigger: { on_change: ["note"] } }],
});
const problems = (def: unknown, c: DefinitionCheckContext = ctx()) => checkDefinition(def, c);
const paths = (def: unknown, c: DefinitionCheckContext = ctx()) => problems(def, c).map((p) => p.path);
const has = (def: unknown, path: string, c: DefinitionCheckContext = ctx()) => {
  const ps = paths(def, c);
  assert.ok(ps.includes(path), `expected a problem at ${path}, got ${JSON.stringify(problems(def, c))}`);
};
const clean = (def: unknown, c: DefinitionCheckContext = ctx()) => assert.deepEqual(problems(def, c), []);

describe("[forms] checkDefinition", () => {
  test("photo_checklist must bind a photo_checklist column; panel is not allowed in a group", () => {
    const photos = ctx({ columns: [col({ key: "name" }), col({ key: "photos", type: "photo_checklist" })] });
    clean(defOf([{ key: "p", column: "photos" }]), photos);
    assert.notDeepEqual(problems(defOf([{ key: "p", type: "photo_checklist" }]), photos), []); // no column
    assert.notDeepEqual(problems(defOf([{ key: "g", type: "group", fields: [{ key: "p", type: "photo_checklist" }] }]), photos), []); // in a group
    assert.notDeepEqual(problems(defOf([{ key: "p", type: "photo_checklist", column: "name" }]), photos), []); // a text column
    const panel = { key: "h", type: "panel", rules: { source: { kind: "view", view: "history" } } };
    clean(defOf([panel]), photos);
    assert.notDeepEqual(problems(defOf([{ key: "g", type: "group", fields: [panel] }]), photos), []);
  });
  test("a valid definition has no problems", () => clean(VALID));
  test("the spec example (bound field without type) passes when its column exists", () => {
    clean(defOf([{ key: "name", column: "name", label: "Legal name", width: "half" }]));
  });
  test("a non-object definition is one problem at the root", () => {
    for (const bad of [null, "x", 3, []]) assert.equal(problems(bad).length, 1);
  });
  test("problems have the FormCheckReport shape {path, message}", () => {
    const [p] = problems(defOf([{ key: "n", column: "missing" }]));
    assert.deepEqual(Object.keys(p).sort(), ["message", "path"]);
    assert.equal(typeof p.message, "string");
  });

  // zod shape and structure
  test("schema_version other than 3 is refused", () => has({ ...VALID, schema_version: 2 }, "schema_version"));
  test("at least one section", () => has({ ...VALID, sections: [] }, "sections"));
  test("a draft with an invalid section columns value (0, 4) is refused", () => {
    for (const columns of [0, 4]) has({ ...VALID, sections: [{ ...VALID.sections[0], columns }] }, "sections.0.columns");
  });
  test("layout must be single, steps or tabs", () => has({ ...VALID, settings: { layout: "grid" } }, "settings.layout"));
  test("bad and duplicate field keys", () => {
    has(withField({ key: "Bad", type: "text" }), `${F0}.key`);
    has(defOf([{ key: "a", type: "text" }, { key: "a", type: "text" }]), "sections.0.fields.1.key");
  });
  test("unknown field type", () => has(withField({ key: "a", type: "hologram" }), `${F0}.type`));
  test("select without options, options_by or options_source", () => has(withField({ key: "s", type: "select" }), `${F0}.rules.options`));
  test("select with options_by or options_source is not reported for missing options", () => {
    clean(withField({ key: "s", type: "select", rules: { options_by: { field: "k", map: { a: [{ value: "x" }] } } } }));
    clean(withField({ key: "s", type: "select", rules: { options_source: { operation: "mock.pincode" } } }));
  });
  test("nested group", () => {
    has(defOf([{ key: "g", type: "group", fields: [{ key: "h", type: "group", fields: [{ key: "x", type: "text" }] }] }]), `${F0}.fields.0`);
  });
  test("unique only on supported types", () => {
    has(withField({ key: "c", type: "checkbox", unique: true }), `${F0}.unique`);
    clean(withField({ key: "c", type: "text", unique: true }));
  });
  test("action ids unique, trigger valid, on_error known", () => {
    const a = { id: "x", operation: "mock.pincode", trigger: { button: true } };
    has(defOf([{ key: "a", type: "text" }], { actions: [a, a] }), "actions.1.id");
    has(defOf([{ key: "a", type: "text" }], { actions: [{ ...a, trigger: {} }] }), "actions.0.trigger");
    has(defOf([{ key: "a", type: "text" }], { actions: [{ ...a, on_error: "explode" }] }), "actions.0.on_error");
  });
  test("an on_change trigger must name a field of the form", () => {
    const act = { id: "x", operation: "mock.pincode", trigger: { on_change: ["ghost"] } };
    has(defOf([{ key: "a", type: "text" }], { actions: [act] }), "actions.0.trigger.on_change.0");
  });
  test("unknown JSONLogic operator in visible_if, section, expression and action when", () => {
    has(withField({ key: "a", type: "text", visible_if: { frobnicate: [1] } }), `${F0}.visible_if`);
    has({ ...VALID, sections: [{ ...VALID.sections[0], visible_if: { frobnicate: [1] } }] }, "sections.0.visible_if");
    has(withField({ key: "a", type: "computed", rules: { expression: { frobnicate: [1] } } }), `${F0}.rules.expression`);
    has(defOf([{ key: "a", type: "text" }], { actions: [{ id: "x", operation: "mock.pincode", trigger: { button: true }, when: { frobnicate: [] } }] }), "actions.0.when");
  });

  // column binding
  test("a bound field needs a table", () => has(VALID, "sections.0.fields.0.column", ctx({ columns: null })));
  test("an unbound form (no table) accepts run-local fields", () => clean(withField({ key: "a", type: "text" }), ctx({ columns: null })));
  test("missing column", () => has(withField({ key: "x", column: "ghost" }), `${F0}.column`));
  test("deleted column", () => {
    has(withField({ key: "name", column: "name" }), `${F0}.column`, ctx({ columns: [col({ key: "name", deletedAt: "2026-01-01T00:00:00Z" })] }));
  });
  test("status column binding refused", () => {
    has(withField({ key: "stage", column: "stage" }), `${F0}.column`, ctx({ columns: [col({ key: "stage", type: "status" })] }));
  });
  test("system columns binding refused", () => {
    has(withField({ key: "c", column: "created_at" }), `${F0}.column`, ctx({ columns: [col({ key: "created_at", type: "created_at", isSystem: true })] }));
  });
  test("tightening a column type is allowed (select subset of column choices)", () => {
    const c = ctx({ columns: [col({ key: "tier", type: "single_select", options: { choices: [{ value: "a", label: "A" }, { value: "b", label: "B" }] } })] });
    clean(withField({ key: "tier", column: "tier", type: "select", rules: { options: [{ value: "a" }] } }), c);
  });
  test("loosening a column type refused (text field on number column)", () => {
    has(withField({ key: "n", column: "n", type: "text" }), `${F0}.type`);
  });
  test("a select field offering values the column doesn't have is refused (real isAssignable)", () => {
    const c = ctx({ columns: [col({ key: "tier", type: "single_select", options: { choices: [{ value: "a", label: "A" }] } })] });
    has(withField({ key: "tier", column: "tier", type: "select", rules: { options: [{ value: "a" }, { value: "zzz" }] } }), `${F0}.type`, c);
  });
  test("compatibility is delegated to ctx.isAssignable (fake refuses everything)", () => {
    has(withField({ key: "name", column: "name", type: "text" }), `${F0}.type`, ctx({ isAssignable: never }));
  });
  test("a bound field without an explicit type is type-checked with the column's field type", () => {
    has(withField({ key: "name", column: "name" }), `${F0}.type`, ctx({ isAssignable: never }));
    let seen: string | undefined;
    const spy: DefinitionCheckContext["isAssignable"] = (from, to, opts) => ((seen = String(from["x-wb-type"])), real(from, to, opts));
    clean(withField({ key: "n", column: "n" }), ctx({ isAssignable: spy }));
    assert.equal(seen, "number");
  });
  test("a bound computed field is not type-checked", () => {
    clean(withField({ key: "name", column: "name", type: "computed", rules: { expression: { var: "a" } } }), ctx({ isAssignable: never }));
  });
  test("constraints are compared: loosening max_length or pattern is refused, tightening passes", () => {
    const c = ctx({ columns: [col({ key: "code", rules: { maxLength: 10, pattern: "^[A-Z]+$" } })] });
    const f = (rules?: unknown) => withField({ key: "code", column: "code", type: "text", ...(rules ? { rules } : {}) });
    clean(f(), c);
    clean(f({ max_length: 5 }), c);
    has(f({ max_length: 20 }), `${F0}.type`, c);
    has(f({ pattern: "^.*$" }), `${F0}.type`, c);
    clean(f({ pattern: "^[A-Z]+$" }), c);
  });
  test("constraints are compared: loosening number min/max is refused, tightening passes", () => {
    const c = ctx({ columns: [col({ key: "qty", type: "number", rules: { min: 0, max: 100 } })] });
    const f = (rules?: unknown) => withField({ key: "qty", column: "qty", type: "number", ...(rules ? { rules } : {}) });
    clean(f(), c);
    clean(f({ min: 10, max: 50 }), c);
    has(f({ min: -5 }), `${F0}.type`, c);
    has(f({ max: 1000 }), `${F0}.type`, c);
  });
  test("unique on a bound field is checked against the column-derived type", () => {
    const c = ctx({ columns: [col({ key: "flag", type: "checkbox" }), col({ key: "name" })] });
    has(withField({ key: "flag", column: "flag", unique: true }), `${F0}.unique`, c);
    clean(withField({ key: "name", column: "name", unique: true }), c);
  });
  test("a bound link's rules.table must be the column's target; multiple is run-local only", () => {
    const c = ctx({
      columns: [col({ key: "vendor", type: "link", linkTableId: "tbl_vendors" })],
      tableIds: new Set(["tbl_vendors", "tbl_other", "vendors", "other"]),
      tableKeyToId: new Map([["vendors", "tbl_vendors"], ["other", "tbl_other"]]),
    });
    const f = (rules?: unknown) => withField({ key: "vendor", column: "vendor", ...(rules ? { rules } : {}) });
    clean(f(), c);
    clean(f({ table: "tbl_vendors" }), c);
    clean(f({ table: "vendors" }), c);
    has(f({ table: "tbl_other" }), `${F0}.rules.table`, c);
    has(f({ table: "other" }), `${F0}.rules.table`, c);
    has(f({ multiple: true }), `${F0}.rules.multiple`, c);
  });
  test("duplicate binding follows planFormWrites: hidden sections are skipped", () => {
    const def = defOf([{ key: "a", column: "name" }]);
    (def.sections as unknown[]).push({ id: "s2", visible_if: false, fields: [{ key: "b", column: "name" }] });
    clean(def);
  });
  test("duplicate binding: provably exclusive visible_if conditions are allowed", () => {
    const eq = (v: unknown) => ({ "==": [{ var: "kind" }, v] });
    clean(defOf([{ key: "a", column: "name", visible_if: eq("x") }, { key: "b", column: "name", visible_if: eq("y") }]));
    clean(defOf([{ key: "a", column: "name", visible_if: { and: [eq("x"), { var: "z" }] } }, { key: "b", column: "name", visible_if: { "==": ["y", { var: "kind" }] } }]));
    has(defOf([{ key: "a", column: "name", visible_if: eq("x") }, { key: "b", column: "name", visible_if: eq("x") }]), "sections.0.fields.1.column");
    has(defOf([{ key: "a", column: "name", visible_if: eq("x") }, { key: "b", column: "name" }]), "sections.0.fields.1.column");
    has(defOf([{ key: "a", column: "name", visible_if: eq("x") }, { key: "b", column: "name", visible_if: { "==": [{ var: "other" }, "y"] } }]), "sections.0.fields.1.column");
  });
  test("exclusive by section visible_if", () => {
    const eq = (v: unknown) => ({ "==": [{ var: "kind" }, v] });
    const def = {
      ...defOf([]),
      sections: [
        { id: "s1", visible_if: eq("x"), fields: [{ key: "a", column: "name" }] },
        { id: "s2", visible_if: eq("y"), fields: [{ key: "b", column: "name" }] },
      ],
    };
    clean(def);
  });
  test("options_by options must be column options when bound", () => {
    const c = ctx({ columns: [col({ key: "tier", type: "single_select", options: { choices: [{ value: "a", label: "A" }] } })] });
    const f = (v: string) => withField({ key: "tier", column: "tier", type: "select", rules: { options_by: { field: "other", map: { x: [{ value: v }] } } } });
    has(f("nope"), `${F0}.rules.options_by`, c);
    assert.ok(!paths(f("a"), c).includes(`${F0}.rules.options_by`));
  });
  test("two fields bound to one column is a problem on the second", () => {
    const def = defOf([{ key: "a", column: "name" }, { key: "b", column: "name" }]);
    has(def, "sections.0.fields.1.column");
    assert.ok(!paths(def).includes("sections.0.fields.0.column"));
  });
  test("duplicate binding across sections", () => {
    const def = { ...VALID, sections: [VALID.sections?.[0] ?? {}, { id: "s2", fields: [{ key: "again", column: "name" }] }] };
    has(def, "sections.1.fields.0.column");
  });
  test("a computed or read-only field sharing a column with an editable one is not a clash", () => {
    clean(defOf([{ key: "a", column: "name" }, { key: "b", column: "name", type: "computed", rules: { expression: { var: "a" } } }]));
    clean(defOf([{ key: "a", column: "name" }, { key: "b", column: "name", read_only: true }]));
  });
  test("read_only_if on a bound column needs no check", () => {
    clean(withField({ key: "name", column: "name", read_only_if: { "==": [1, 1] } }));
  });

  // options sources, links
  test("options_source needs a read-only operation", () => {
    const src = (operation: string) => withField({ key: "s", type: "select", rules: { options_source: { operation } } });
    has(src("mock.create_vendor"), `${F0}.rules.options_source`);
    has(src("mock.ghost"), `${F0}.rules.options_source`);
    clean(src("mock.pincode"));
  });
  test("options_source only on run-local fields", () => {
    has(withField({ key: "name", column: "name", type: "select", rules: { options_source: { operation: "mock.pincode" } } }), `${F0}.rules.options_source`);
  });
  test("link rules.table must exist (key or id in tableIds)", () => {
    has(withField({ key: "v", type: "link", rules: { table: "ghosts" } }), `${F0}.rules.table`);
    clean(withField({ key: "v", type: "link", rules: { table: "vendors" } }));
  });
  test("a bound link column with a resolved target passes", () => {
    const c = ctx({ columns: [col({ key: "vendor", type: "link", linkTableId: "vendors" })], tableIds: new Set(["vendors"]) });
    clean(withField({ key: "vendor", column: "vendor" }), c);
  });

  // patterns
  test("pattern must compile", () => {
    has(withField({ key: "a", type: "text", rules: { pattern: "(" } }), `${F0}.rules.pattern`);
  });
  test("pattern is capped at 500 characters", () => {
    assert.equal(MAX_PATTERN_LENGTH, 500);
    clean(withField({ key: "a", type: "text", rules: { pattern: "a".repeat(500) } }));
    has(withField({ key: "a", type: "text", rules: { pattern: "a".repeat(501) } }), `${F0}.rules.pattern`);
  });
  test("catastrophic patterns are refused (nested quantifiers, repeated overlapping alternation)", () => {
    for (const p of ["(a+)+", "(a*)*", "(a+)*$", "^(\\w+\\s?)*$", "((ab)*c*)+", "(x{2,})+", "(a|a)+", "(?:a+)+b", "(a|b+)*",
      "^(\\w|\\d)+$", "(.|\\s)*x$", "^(a+){1,30}$", "^(a|aa)+$", "(a|a?)+", "\\d*\\d*\\d*", "(.*a){3}", "(a?)*", "(a+){3}"]) {
      has(withField({ key: "a", type: "text", rules: { pattern: p } }), `${F0}.rules.pattern`);
    }
  });
  test("ordinary patterns are accepted", () => {
    for (const p of ["^[A-Z]{5}[0-9]{4}[A-Z]$", "^\\d{6}$", "^(ab)+$", "^[a-z]+(-[a-z]+)?$", "(a{1,3}){1,3}", "[(+*]+", "\\(a+\\)+", "^(?:KA|MH)\\d{2}$", "^(\\d+)?x$",
      "^[a-z0-9]+(-[a-z0-9]+)*$", "^(\\d+,)*\\d+$", "^(\\w+\\s)*\\w+$", "^(\\d+\\.){3}\\d+$", "(KA|MH)+", "(a+){2}", "^\\s*\\w+\\s*$", "^\\d{3}-\\d{4}$"]) {
      clean(withField({ key: "a", type: "text", rules: { pattern: p } }));
    }
  });
  test("unsafePattern explains itself", () => {
    assert.equal(unsafePattern("^a+$"), null);
    assert.match(unsafePattern("(a+)+") ?? "", /nested/i);
  });
  test("pattern rule applies inside groups", () => {
    has(defOf([{ key: "g", type: "group", fields: [{ key: "a", type: "text", rules: { pattern: "(a+)+" } }] }]), `${F0}.fields.0.rules.pattern`);
  });

  // operations and functions
  test("verification, action and options operations must exist", () => {
    has(withField({ key: "v", type: "verification", rules: { operation: "mock.ghost" } }), `${F0}.rules.operation`);
    clean(withField({ key: "v", type: "verification", rules: { operation: "mock.dl_verify" } }));
    has(defOf([{ key: "a", type: "text" }], { actions: [{ id: "x", operation: "mock.ghost", trigger: { button: true } }] }), "actions.0.operation");
  });
  test("a verification field cannot be read-only, defaulted or prefilled", () => {
    const rules = { operation: "mock.dl_verify" };
    has(withField({ key: "v", type: "verification", read_only: true, rules }), `${F0}.read_only`);
    has(withField({ key: "v", type: "verification", read_only_if: { "==": [{ var: "form.skip" }, true] }, rules }), `${F0}.read_only_if`);
    has(withField({ key: "v", type: "verification", default: { call_id: "x", ok: true }, rules }), `${F0}.default`);
    has(withField({ key: "v", type: "verification", prefill: "form.x", rules }), `${F0}.prefill`);
  });
  test("function must exist", () => {
    has(withField({ key: "c", type: "computed", rules: { function: { functionId: "ghost", versionId: null, bindings: [] } } }), `${F0}.rules.function`);
  });
  test("unpublished function refused", () => {
    const c = ctx({ functions: new Map([[FN, { published: false }]]) });
    has(withField({ key: "c", type: "computed", rules: { function: { functionId: FN, versionId: null, bindings: [] } } }), `${F0}.rules.function`, c);
    clean(withField({ key: "c", type: "computed", rules: { function: { functionId: FN, versionId: null, bindings: [] } } }));
  });
  test("a pinned function version must be a version of that function", () => {
    const c = ctx({ functions: new Map([[FN, { published: true, versions: new Set(["v1"]) }]]) });
    const pin = (versionId: string | null) => withField({ key: "c", type: "computed", rules: { function: { functionId: FN, versionId, bindings: [] } } });
    clean(pin("v1"), c);
    clean(pin(null), c);
    has(pin("other-fn-version"), `${F0}.rules.function`, c);
  });
  test("one problem per rule violation, not per pass (no duplicates)", () => {
    const ps = problems(withField({ key: "x", column: "ghost" }));
    assert.equal(ps.length, new Set(ps.map((p) => `${p.path}|${p.message}`)).size);
  });

  test("unsafePattern is total: malformed and odd patterns never throw", () => {
    for (const p of ["(", ")", "[", "a{", "a{1,", "\\", "(?<n>a)\\k<n>+", "(?<=a)b", "(?!a)+", "*a", "a**", "[\\]", "\\u{1F600}+", "\\p{L}+", "a|", "|", "(|)*"]) {
      assert.doesNotThrow(() => unsafePattern(p), p);
    }
    assert.doesNotThrow(() => unsafePattern("(".repeat(499)));
    assert.doesNotThrow(() => unsafePattern("(a|".repeat(160)));
  });
  test("never throws on a deeply nested definition (nested JSONLogic, nested groups)", () => {
    let logic: unknown = { var: "a" };
    for (let i = 0; i < 20000; i++) logic = { "!": [logic] };
    const p1 = problems(withField({ key: "a", type: "text", visible_if: logic }));
    assert.equal(p1.length, 1);
    assert.equal(p1[0].path, "");
    assert.match(p1[0].message, /too deeply nested/);
    let g: unknown = { key: "x", type: "text" };
    for (let i = 0; i < 5000; i++) g = { key: "g", type: "group", fields: [g] };
    const p2 = problems(defOf([g]));
    assert.equal(p2.length, 1);
    assert.equal(p2[0].path, "");
    assert.match(p2[0].message, /too deeply nested/);
  });
  test("a moderately nested JSONLogic rule is fine", () => {
    let logic: unknown = { var: "a" };
    for (let i = 0; i < 10; i++) logic = { "!": [logic] };
    clean(withField({ key: "a", type: "text", visible_if: logic }));
  });
  test("an oversized definition is one root problem", () => {
    const p = problems(withField({ key: "a", type: "text", help: "x".repeat(1_100_000) }));
    assert.equal(p.length, 1);
    assert.equal(p[0].path, "");
    assert.match(p[0].message, /too large/);
  });
  test("a throwing context is one root problem, not an exception", () => {
    const boom: DefinitionCheckContext["isAssignable"] = () => {
      throw new Error("boom");
    };
    const p = problems(withField({ key: "name", column: "name", type: "text" }), ctx({ isAssignable: boom }));
    assert.equal(p.length, 1);
    assert.equal(p[0].path, "");
  });
});

describe("[rules] checkDefinition as_of_field", () => {
  const withAsOf = (key: string | null) =>
    defOf([{ key: "d", type: "date" }, { key: "t", type: "text" }, { key: "c", type: "computed", rules: { expression: { "+": [1, 1] } } }], {
      settings: { store_at: null, submit_label: "Submit", layout: "single", as_of_field: key },
    });
  test("[rules] a date field, or none, is fine", () => {
    clean(withAsOf("d"));
    clean(withAsOf(null));
  });
  test("[rules] a missing, text or computed field is a problem", () => {
    has(withAsOf("nope"), "settings.as_of_field");
    has(withAsOf("t"), "settings.as_of_field");
    has(withAsOf("c"), "settings.as_of_field");
  });
});

describe("[rules] checkDefinition save on change", () => {
  const withSave = (save: "submit" | "change") =>
    defOf([{ key: "t", type: "text" }], { settings: { store_at: null, submit_label: "Submit", layout: "single", save } });
  test("[rules] save: change on a form with no table is a problem; the default and a table are fine", () => {
    has(withSave("change"), "settings.save", ctx({ columns: null }));
    clean(withSave("change"));
    clean(withSave("submit"), ctx({ columns: null }));
  });
});
