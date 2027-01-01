import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { getJsonPath, isJsonPath, parseJsonPath, mapOutput, pickMapped, renderInputs } from "./templates.ts";
import { evalLogic, resolvePath, roundHalfAway } from "./logic.ts";
import { fieldOptions, isReadOnly, normalizePhone, parseDateTime } from "./evaluate.ts";

describe("[forms] templates and logic helpers", () => {
  test("renderInputs: a __proto__ key stays data and does not touch the prototype", () => {
    const out = renderInputs(JSON.parse('{"__proto__":{"x":"{{a}}"},"k":"{{a}}"}'), { a: 1 }) as Record<string, unknown>;
    assert.deepEqual(Object.keys(out), ["__proto__", "k"]);
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyDescriptor(out, "__proto__")?.value, { x: 1 });
    assert.equal(({} as Record<string, unknown>).x, undefined);
  });

  const root = { form: { pin: "560001", n: 5, flag: false, obj: { a: 1 }, none: null }, actor: { id: "u1" } };

  test("renderInputs: an exact token keeps the JSON type", () => {
    assert.equal(renderInputs("{{form.n}}", root), 5);
    assert.equal(renderInputs("{{ form.flag }}", root), false);
    assert.deepEqual(renderInputs("{{form.obj}}", root), { a: 1 });
    assert.equal(renderInputs("{{form.missing}}", root), null);
    assert.equal(renderInputs("{{form.none}}", root), null);
  });

  test("renderInputs / resolvePath: only own properties; array indexes like jsonb #>", () => {
    assert.equal(renderInputs("{{form.constructor}}", root), null);
    assert.equal(renderInputs("{{form.__proto__}}", root), null);
    assert.equal(renderInputs("x{{form.toString}}", root), "x");
    const arr = { a: [10, 20, 30] };
    assert.equal(resolvePath(arr, "a.-1"), 30);
    assert.equal(resolvePath(arr, "a.01"), 20);
    assert.equal(resolvePath(arr, "a.+1"), 20);
    assert.equal(resolvePath(arr, "a.-4"), undefined);
    assert.equal(resolvePath(arr, "a.3"), undefined);
    for (const bad of ["a.", "a.1e0", "a.0x1", "a.1.0"]) assert.equal(resolvePath(arr, bad), undefined, bad);
    // A value that looks like a token is not expanded again (single pass).
    assert.equal(renderInputs("{{form.a}}-{{form.b}}", { form: { a: "{{form.b}}", b: "B" } }), "{{form.b}}-B");
  });

  test("renderInputs: mixed text interpolates (missing → empty)", () => {
    assert.equal(renderInputs("PIN {{form.pin}}!", root), "PIN 560001!");
    assert.equal(renderInputs("{{form.pin}}-{{form.missing}}", root), "560001-");
    assert.equal(renderInputs("{{form.n}}{{form.n}}", root), "55");
  });

  test("renderInputs: objects and arrays recurse; other values are literal", () => {
    assert.deepEqual(
      renderInputs({ pin: "{{form.pin}}", list: ["{{form.n}}", "x", 3], nested: { who: "{{actor.id}}" }, lit: true }, root),
      { pin: "560001", list: [5, "x", 3], nested: { who: "u1" }, lit: true },
    );
    assert.equal(renderInputs("plain", root), "plain");
    assert.equal(renderInputs(undefined, root), null);
  });

  test("getJsonPath: dots, indexes, quoted keys", () => {
    const doc = { a: { b: [{ c: 1 }, { c: 2 }] }, "odd key": { x: "y" }, items: [10, 20] };
    assert.deepEqual(getJsonPath(doc, "$"), doc);
    assert.equal(getJsonPath(doc, "$.a.b[1].c"), 2);
    assert.equal(getJsonPath(doc, "$.a.b.0.c"), 1);
    assert.equal(getJsonPath(doc, "$['odd key'].x"), "y");
    assert.equal(getJsonPath(doc, '$["odd key"]["x"]'), "y");
    assert.equal(getJsonPath(doc, "items[1]"), 20);
    assert.equal(getJsonPath(doc, "$.a.nope.c"), undefined);
    assert.equal(getJsonPath(doc, "$.items[5]"), undefined);
    assert.equal(getJsonPath(doc, "$.a..b"), undefined);
    assert.equal(isJsonPath("$.a[0]"), true);
    assert.equal(isJsonPath("$.a["), false);
  });

  test("getJsonPath reads own properties and canonical array indexes only", () => {
    assert.equal(getJsonPath({}, "$.constructor"), undefined);
    assert.equal(getJsonPath({}, "$.__proto__"), undefined);
    assert.equal(getJsonPath({}, "$['toString']"), undefined);
    assert.equal(getJsonPath(Object.create({ inherited: 1 }), "$.inherited"), undefined);
    assert.equal(getJsonPath(JSON.parse('{"__proto__": {"x": 1}}'), "$.__proto__.x"), 1);
    assert.equal(getJsonPath({ xs: [1, 2] }, "$.xs.length"), undefined);
    assert.equal(getJsonPath({ xs: [1, 2] }, "$.xs.map"), undefined);
    assert.equal(getJsonPath({ xs: [1, 2] }, "$.xs.01"), undefined);
  });

  test("parseJsonPath: escapes in double quotes; strict needs $ and identifiers, lenient does not", () => {
    assert.deepEqual(parseJsonPath('$["q\\"uote"]'), ['q"uote']);
    assert.deepEqual(parseJsonPath('$["back\\\\slash"]', true), ["back\\slash"]);
    assert.deepEqual(parseJsonPath("$.a[0]['b c']"), ["a", "0", "b c"]);
    assert.deepEqual(parseJsonPath("$.a[0].b", true), ["a", "0", "b"]);
    for (const bad of ["", "a.b", "$.1a", "$.a-b", "$['a']", '$["\\x"]']) assert.equal(parseJsonPath(bad, true), null, bad);
    assert.deepEqual(parseJsonPath("a.b"), ["a", "b"]);
    assert.deepEqual(parseJsonPath("$.a-b"), ["a-b"]);
  });

  test("mapOutput: empty mapping passes the body; missing paths are null", () => {
    const body = { city: "Bengaluru", state: "KA" };
    assert.deepEqual(mapOutput(body, {}), body);
    assert.deepEqual(mapOutput(body, undefined), body);
    assert.deepEqual(mapOutput(body, { c: "$.city", z: "$.zip" }), { c: "Bengaluru", z: null });
    assert.deepEqual(pickMapped(body, { city: "$.city", zip: "$.zip" }), { city: "Bengaluru" });
  });

  test("logic ops: arithmetic with coercion and nulls", () => {
    assert.equal(evalLogic({ "+": [1, "2", 3.5] }, {}), 6.5);
    assert.equal(evalLogic({ "*": [{ var: "a" }, 2] }, { a: "4" }), 8);
    assert.equal(evalLogic({ "+": [1, { var: "missing" }] }, {}), null);
    assert.equal(evalLogic({ "/": [1, 0] }, {}), null);
    assert.equal(evalLogic({ "%": [-7, 3] }, {}), -1);
    assert.equal(evalLogic({ "-": [0] }, {}), 0);
    assert.equal(Object.is(evalLogic({ "-": [0] }, {}), -0), false);
    assert.equal(evalLogic({ min: [] }, {}), null);
    assert.equal(evalLogic({ ">": [{ "+": [1, 1] }, 1] }, {}), true);
  });

  test("logic ops: round is half away from zero on decimals", () => {
    assert.equal(roundHalfAway(1.005, 2), 1.01);
    assert.equal(roundHalfAway(2.5, 0), 3);
    assert.equal(roundHalfAway(-2.5, 0), -3);
    assert.equal(roundHalfAway(1234.5, -2), 1200);
    assert.equal(evalLogic({ round: [{ "/": [2, 3] }, 3] }, {}), 0.667);
  });

  test("logic ops: strings by code point", () => {
    assert.equal(evalLogic({ cat: ["a", 1, true, null] }, {}), "a1true");
    assert.equal(evalLogic({ substr: ["😀abc", 1, 2] }, {}), "ab");
    assert.equal(evalLogic({ substr: ["hello", -10] }, {}), "hello");
    assert.equal(evalLogic({ substr: ["hello", 10] }, {}), "");
    assert.equal(evalLogic({ length: "😀ab" }, {}), 3);
    assert.equal(evalLogic({ length: { var: "x" } }, {}), 0);
    assert.equal(evalLogic({ length: [{ a: 1, b: 2 }] }, {}), 2);
  });

  test("phone / datetime helpers", () => {
    assert.equal(normalizePhone("+1 (555) 010-9999"), "+15550109999");
    assert.equal(normalizePhone("555"), null);
    assert.equal(parseDateTime("2026-01-01T00:00:00Z"), Date.UTC(2026, 0, 1));
    assert.equal(parseDateTime("2026-01-01T05:30:00+05:30"), Date.UTC(2026, 0, 1));
    assert.equal(parseDateTime("2026-01-01T00:00:00.250-0100"), Date.UTC(2026, 0, 1, 1, 0, 0, 250));
    assert.equal(parseDateTime("2026-01-01T24:00"), null);
    assert.equal(parseDateTime("2023-02-29T10:00"), null);
    assert.equal(parseDateTime("2024-02-29T10:00") !== null, true);
  });

  test("fieldOptions: options_by prefers the item's sibling inside a group row", () => {
    const rules = { options_by: { field: "kind", map: { a: [{ value: 1 }], b: [{ value: 2 }] } } };
    assert.deepEqual(fieldOptions(rules, { form: { kind: "a" } }), [{ value: 1 }]);
    assert.deepEqual(fieldOptions(rules, { form: { kind: "a" }, item: { kind: "b" } }), [{ value: 2 }]);
    assert.deepEqual(fieldOptions(rules, { form: {} }), []);
    assert.deepEqual(fieldOptions({ options: [{ value: "x" }] }, {}), [{ value: "x" }]);
  });

  test("isReadOnly: read_only, computed and read_only_if", () => {
    assert.equal(isReadOnly({ key: "a", type: "text", read_only: true }, {}), true);
    assert.equal(isReadOnly({ key: "a", type: "computed" }, {}), true);
    assert.equal(isReadOnly({ key: "a", type: "text", read_only_if: { "==": [{ var: "actor.role" }, "member"] } }, { actor: { role: "member" } }), true);
    assert.equal(isReadOnly({ key: "a", type: "text", read_only_if: { "==": [{ var: "actor.role" }, "member"] } }, { actor: { role: "admin" } }), false);
  });
});
