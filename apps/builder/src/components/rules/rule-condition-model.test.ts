import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resyncMode } from "./rule-condition-model.ts";

const call = { rule: ["fare_ok", { km: { var: "form.km" } }] };
const rows = { and: [{ "==": [{ var: "form.a" }, 1] }] };

describe("[rules] condition mode follows the value", () => {
  test("shows a single rule call as the rule", () => {
    assert.equal(resyncMode("rows", call), "rule");
    assert.equal(resyncMode("rule", call), "rule");
  });
  test("shows rows (never hides them behind rule mode) for a non-empty value that is not one rule call", () => {
    assert.equal(resyncMode("rule", rows), "rows");
    assert.equal(resyncMode("rule", { rule: ["a"], extra: 1 }), "rows");
    assert.equal(resyncMode("rule", { rule: [1] }), "rows");
    assert.equal(resyncMode("rows", rows), "rows");
  });
  test("keeps the chosen mode for an empty value", () => {
    assert.equal(resyncMode("rule", null), "rule");
    assert.equal(resyncMode("rows", undefined), "rows");
  });
});
