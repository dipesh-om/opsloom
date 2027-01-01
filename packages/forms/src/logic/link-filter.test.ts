import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isAssignable } from "@wb/types";
import { checkDefinition } from "./check.ts";
import type { DefinitionCheckContext } from "./check.ts";
import { linkFilterRefs, resolveLinkFilter } from "./link-filter.ts";
import { formDefinitionSchema } from "./schema.ts";
import { validateForm } from "./validate.ts";
import type { FormDefinition, FormField } from "./types.ts";

const T = "11111111-1111-4111-8111-111111111111";
const R1 = "22222222-2222-4222-8222-222222222222";
const filter = { "==": [{ var: "city" }, { var: "form.city" }] };

const defOf = (fields: unknown[]) => ({
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "S", description: null, columns: 1, visible_if: null, fields }],
  actions: [],
});
const hub = { key: "hub", type: "link", label: "Hub", rules: { table: T, link_filter: filter } };
const city = { key: "city", type: "text", label: "City" };
const ctx = (o: Partial<DefinitionCheckContext> = {}): DefinitionCheckContext => ({
  columns: null,
  tableIds: new Set([T]),
  operations: new Map(),
  functions: new Map(),
  isAssignable,
  tableColumns: new Map([[T, new Set(["city", "name"])]]),
  ...o,
});
const msgs = (fields: unknown[], c = ctx()) => checkDefinition(defOf(fields), c).map((p) => p.message);

describe("[forms] link_filter (CE-O7 G1)", () => {
  test("refs: target columns and form fields are told apart", () => {
    assert.deepEqual(linkFilterRefs({ and: [filter, { "!=": [{ var: ["status", "x"] }, "closed"] }] }), { columns: ["city", "status"], formFields: ["city"] });
  });

  test("form references become literals; target columns stay", () => {
    assert.deepEqual(resolveLinkFilter(filter, { city: "Pune" }), { "==": [{ var: "city" }, "Pune"] });
    assert.deepEqual(resolveLinkFilter(filter, {}), { "==": [{ var: "city" }, null] });
    assert.deepEqual(resolveLinkFilter({ in: [{ var: "zone" }, { var: "form.zones" }] }, { zones: ["a", "b"] }), { in: [{ var: "zone" }, ["a", "b"]] });
  });

  test("a form value can never become an operator", () => {
    const out = resolveLinkFilter(filter, { city: { var: "secret" } });
    assert.deepEqual(out, { "==": [{ var: "city" }, null] });
    assert.deepEqual(resolveLinkFilter(filter, { city: { id: "abc", title: "x" } }), { "==": [{ var: "city" }, "abc"] });
  });

  test("the schema accepts it on a link field and refuses it elsewhere, on itself, and with rule calls", () => {
    assert.equal(formDefinitionSchema.safeParse(defOf([city, hub])).success, true);
    assert.equal(formDefinitionSchema.safeParse(defOf([{ ...city, rules: { link_filter: filter } }])).success, false);
    assert.equal(formDefinitionSchema.safeParse(defOf([{ ...hub, rules: { table: T, link_filter: { "==": [{ var: "city" }, { var: "form.hub" }] } } }])).success, false);
    assert.equal(formDefinitionSchema.safeParse(defOf([city, { ...hub, rules: { table: T, link_filter: { rule: ["r"] } } }])).success, false);
  });

  test("publish check: unknown target column, unknown form field", () => {
    assert.deepEqual(msgs([city, hub]), []);
    assert.match(msgs([city, { ...hub, rules: { table: T, link_filter: { "==": [{ var: "nope" }, 1] } } }])[0]!, /Column "nope" isn't a column of the linked table/);
    assert.match(msgs([hub])[0]!, /Field "city" doesn't exist in this form/);
  });

  test("the link hook gets the resolved filter; a field without one is called as before", async () => {
    const calls: unknown[][] = [];
    const checks = { link: async (...a: unknown[]) => (calls.push(a), new Set([R1])) };
    const def = defOf([city, hub, { key: "plain", type: "link", rules: { table: T } }]) as unknown as FormDefinition;
    const r = await validateForm(def, { city: "Pune", hub: R1, plain: R1 }, {}, checks as never);
    assert.deepEqual(r.errors, {});
    assert.deepEqual(calls[0]!.slice(0, 3), [T, [R1], { "==": [{ var: "city" }, "Pune"] }]);
    // the 4th argument says which field and path the ids belong to (the service skips the filter for a link the stored row already holds)
    assert.deepEqual((calls[0]![3] as { field: { key: string }; path: string }).path, "hub");
    assert.equal(calls[1]!.length, 2);
  });

  test("a row the filter excludes is refused", async () => {
    const def = defOf([city, hub]) as unknown as FormDefinition;
    const r = await validateForm(def, { city: "Pune", hub: R1 }, {}, { link: async (_t: string, _ids: string[], f?: unknown) => (f ? new Set<string>() : new Set([R1])) });
    assert.deepEqual(r.errors, { hub: "Record not found in this workspace" });
  });
});

describe("[forms] link_filter shapes (CE-O7 G1)", () => {
  test("and / or of ==, != and in become row-list filters", async () => {
    const { linkFilterItems } = await import("./link-filter.ts");
    assert.deepEqual(linkFilterItems({ "==": [{ var: "city" }, "Pune"] }), [{ column: "city", op: "eq", value: "Pune" }]);
    assert.deepEqual(linkFilterItems({ and: [{ "!=": [{ var: "status" }, "closed"] }, { in: [{ var: "zone" }, ["a", "b"]] }] }), [
      { column: "status", op: "neq", value: "closed" },
      { column: "zone", op: "in", value: ["a", "b"] },
    ]);
    assert.deepEqual(linkFilterItems({ "==": ["Pune", { var: "city" }] }), [{ column: "city", op: "eq", value: "Pune" }]);
    assert.deepEqual(linkFilterItems({ "==": [{ var: "city" }, null] }), [{ column: "city", op: "is_empty" }]);
    assert.deepEqual(linkFilterItems({ or: [{ "==": [{ var: "a" }, 1] }, { "==": [{ var: "b" }, 2] }] }), [
      { any: [{ column: "a", op: "eq", value: 1 }, { column: "b", op: "eq", value: 2 }] },
    ]);
  });

  test("anything else is not a supported filter", async () => {
    const { linkFilterItems, isSupportedLinkFilter } = await import("./link-filter.ts");
    for (const f of [{ "<": [{ var: "n" }, 3] }, { "==": [{ var: "a" }, { var: "b" }] }, { "!": [{ var: "a" }] }, { and: [] }, { or: [{ "==": [{ var: "a" }, 1] }] }, { "==": [{ var: "a.b" }, 1] }]) {
      assert.equal(linkFilterItems(f), null, JSON.stringify(f));
    }
    assert.equal(isSupportedLinkFilter({ "==": [{ var: "city" }, { var: "form.city" }] }), true);
    assert.equal(isSupportedLinkFilter({ "<": [{ var: "n" }, 3] }), false);
  });

  test("the schema refuses a filter outside the supported shapes", () => {
    assert.equal(formDefinitionSchema.safeParse(defOf([city, { ...hub, rules: { table: T, link_filter: { "<": [{ var: "n" }, 3] } } }])).success, false);
  });
});

describe("[forms] link_filter limits and hostile keys (CE-O7 G1)", () => {
  test("a filter over the size or condition caps is refused", async () => {
    const { isSupportedLinkFilter, linkFilterItems } = await import("./link-filter.ts");
    const many = { and: Array.from({ length: 21 }, (_, i) => ({ "==": [{ var: `c${i}` }, 1] })) };
    assert.equal(linkFilterItems(many), null);
    assert.equal(isSupportedLinkFilter({ and: many.and.slice(0, 20) }), true);
    assert.equal(isSupportedLinkFilter({ in: [{ var: "a" }, Array.from({ length: 900 }, (_, i) => `value-${i}`)] }), false);
  });

  test("__proto__ / constructor keys never reach the prototype or a value", async () => {
    const { resolveLinkFilter, linkFilterItems, isSupportedLinkFilter } = await import("./link-filter.ts");
    const hostile = JSON.parse('{"__proto__":[{"var":"a"},1]}');
    const out = resolveLinkFilter(hostile, {});
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.deepEqual(Object.keys(out), ["__proto__"]);
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);
    assert.equal(linkFilterItems(out), null);
    assert.equal(isSupportedLinkFilter(hostile), false);
    assert.equal(formDefinitionSchema.safeParse(defOf([city, { ...hub, rules: { table: T, link_filter: hostile } }])).success, false);
    // a form field named like an inherited property reads as empty, and a substituted object value is null
    const f = { "==": [{ var: "city" }, { var: "form.constructor" }] };
    assert.deepEqual(resolveLinkFilter(f, {}), { "==": [{ var: "city" }, null] });
    assert.deepEqual(resolveLinkFilter({ "==": [{ var: "city" }, { var: "form.__proto__" }] }, {}), { "==": [{ var: "city" }, null] });
    assert.deepEqual(resolveLinkFilter(filter, JSON.parse('{"city":{"__proto__":{"id":"x"},"constructor":1}}')), { "==": [{ var: "city" }, null] });
  });
});
