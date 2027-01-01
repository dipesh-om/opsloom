import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { conditionFields, formulaProblems, normalizeRowsBody, paramsKey, parseFormula, swapParamRefs, textOfBody, typeEnvOf } from "./expression-text.ts";

const params = { rate_per_km: { type: "currency" as const, value: 12 } };
const inputs = { visit_km: { type: "number" as const, required: true }, paid: { type: "boolean" as const, required: false } };

describe("[rules] formula text", () => {
  test("text to JSON to text is stable", () => {
    const text = "(visit_km + 3) × rate_per_km";
    const r = parseFormula(text, params);
    assert.ok(r.ok);
    assert.deepEqual(r.expr, { "*": [{ "+": [{ var: "visit_km" }, 3] }, { param: "rate_per_km" }] });
    assert.equal(textOfBody(r.expr, params), text);
    const again = parseFormula(textOfBody(r.expr, params), params);
    assert.ok(again.ok);
    assert.deepEqual(again.expr, r.expr);
  });

  test("empty text is no formula", () => {
    assert.deepEqual(parseFormula("  ", params), { ok: true, expr: null });
    assert.equal(textOfBody(null, params), "");
  });

  test("errors map to markers at their 1-based line and column", () => {
    const r = parseFormula("a + b @ c", params);
    assert.ok(!r.ok);
    assert.equal(r.marker.column, 7);
    const r2 = parseFormula("a + (b", params);
    assert.ok(!r2.ok);
    assert.equal(r2.marker.line, 1);
    const r3 = parseFormula("abc  $", params);
    assert.ok(!r3.ok);
    assert.equal(r3.marker.column, 6);
    assert.equal(r3.marker.offset, 5);
    assert.ok(r3.marker.message.length > 0);
  });

  test("type problems and condition fields", () => {
    const r = parseFormula('visit_km + "x"', params);
    assert.ok(r.ok);
    assert.ok(formulaProblems(r.expr, inputs, params).length > 0);
    assert.deepEqual(formulaProblems({ "+": [{ var: "visit_km" }, 1] }, inputs, params), []);
    assert.equal(typeEnvOf(inputs, params).inputs.as_of, "date");
    assert.deepEqual(conditionFields(inputs, params).map((f) => f.path), ["visit_km", "paid", "as_of", "rate_per_km"]);
  });
});

describe("[rules] condition rows param refs", () => {
  test("param refs swap to var and back", () => {
    const e = { "==": [{ param: "rate_per_km" }, { var: "visit_km" }] };
    const v = swapParamRefs(e, params, "var");
    assert.deepEqual(v, { "==": [{ var: "rate_per_km" }, { var: "visit_km" }] });
    assert.deepEqual(swapParamRefs(v, params, "param"), e);
  });
});

describe("[rules] condition rows bodies round trip", () => {
  const roundTrip = (rows: unknown) => {
    const body = normalizeRowsBody(rows);
    const text = textOfBody(body, params);
    assert.ok(!text.includes("⟨"), text);
    const r = parseFormula(text, params);
    assert.ok(r.ok, text);
    assert.deepEqual(r.expr, body);
    return body;
  };

  test("is_filled rows (unwrapped !!) become array form and round trip", () => {
    assert.deepEqual(roundTrip({ "!!": { var: "visit_km" } }), { "!!": [{ var: "visit_km" }] });
    roundTrip({ and: [{ "!!": { var: "visit_km" } }, { "!": [{ "!!": { var: "paid" } }] }] });
  });

  test("length comparison rows (unwrapped length) round trip", () => {
    assert.deepEqual(roundTrip({ ">": [{ length: { var: "visit_km" } }, 2] }), { ">": [{ length: [{ var: "visit_km" }] }, 2] });
  });

  test("other shapes are untouched", () => {
    const e = { "==": [{ var: "visit_km" }, 1] };
    assert.deepEqual(normalizeRowsBody(e), e);
  });
});

describe("[rules] formula params key", () => {
  test("paramsKey is order independent and changes with names", () => {
    assert.equal(paramsKey({ b: params.rate_per_km, a: params.rate_per_km }), paramsKey({ a: params.rate_per_km, b: params.rate_per_km }));
    assert.notEqual(paramsKey(params), paramsKey({}));
  });
});
