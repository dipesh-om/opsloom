import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { recordFromRows, rowsOfRecord, stableJson } from "./template-rows.ts";

describe("[builder-ui] name and template rows", () => {
  test("rows round-trip a saved map, non-strings keep their type while the text is unchanged", () => {
    const orig = { qty: 3, ok: true, name: "{{payload.name}}", nested: { a: 1 } };
    const rows = rowsOfRecord(orig);
    assert.deepEqual(rows.map((r) => r.text), ["3", "true", "{{payload.name}}", '{"a":1}']);
    const r = recordFromRows(orig, rows);
    assert.deepEqual(r.errors, {});
    assert.deepEqual(r.value, orig);
    const edited = recordFromRows(orig, rows.map((x) => (x.key === "qty" ? { ...x, text: "4" } : x)));
    assert.equal(edited.value.qty, 4, "an edited number is still a number");
  });
  test("blank rows are ignored; a value without a name, a repeated name and an empty value are refused by row", () => {
    const r = recordFromRows({}, [{ key: "", text: "" }, { key: "", text: "x" }, { key: "a", text: "1" }, { key: "a", text: "2" }, { key: "b", text: "" }]);
    assert.deepEqual(r.errors, { 1: "Enter the name", 3: "This name is used twice", 4: "Enter a value or a template" });
    assert.deepEqual(r.value, { a: "1" });
    assert.deepEqual(recordFromRows({}, [{ key: "h", text: "" }], { requireText: false }).value, { h: "" });
  });
  test("a literal is read by the column's type; a template stays text; a bad literal is refused", () => {
    const types = { qty: "number", done: "checkbox", sku: "text" };
    const r = recordFromRows({}, [{ key: "qty", text: "5" }, { key: "done", text: "true" }, { key: "sku", text: "5" }], { types });
    assert.deepEqual(r.value, { qty: 5, done: true, sku: "5" });
    const t = recordFromRows({}, [{ key: "qty", text: "{{payload.n}}" }], { types });
    assert.deepEqual(t.value, { qty: "{{payload.n}}" });
    const bad = recordFromRows({}, [{ key: "qty", text: "five" }], { types });
    assert.match(bad.errors[0]!, /number/);
  });
  test("a __proto__ name stays data", () => {
    const r = recordFromRows({}, [{ key: "__proto__", text: "x" }]);
    assert.equal(Object.getPrototypeOf(r.value), Object.prototype);
    assert.deepEqual(Object.keys(r.value), ["__proto__"]);
  });
  test("stableJson ignores key order", () => {
    assert.equal(stableJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }), stableJson({ a: { c: null, d: [1, { y: 2, z: 1 }] }, b: 1 }));
    assert.notEqual(stableJson([1, 2]), stableJson([2, 1]));
  });
  test("an edited non-string value keeps its JSON type when the new text is valid JSON of that type", () => {
    const orig = { qty: 3, ok: true, tags: ["a"] };
    const r = recordFromRows(orig, [{ key: "qty", text: "4" }, { key: "ok", text: "false" }, { key: "tags", text: '["a","b"]' }]);
    assert.deepEqual(r.value, { qty: 4, ok: false, tags: ["a", "b"] });
    const t = recordFromRows(orig, [{ key: "qty", text: "{{payload.n}}" }, { key: "ok", text: "yes" }]);
    assert.deepEqual(t.value, { qty: "{{payload.n}}", ok: "yes" }, "a template or other text becomes text");
  });
});
