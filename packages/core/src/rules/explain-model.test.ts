import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuleExplainDTO } from "@wb/types";
import { explainErrorText, explainInputs, originText, showValue, traceWithheld, visibleTrace } from "./explain-model.ts";

const trace = { rule: { key: "fuel", versionNo: 2, kind: "expression" }, asOf: "2026-10-01", input: {}, value: 12, errors: [], nodes: [], calls: [] } as unknown as RuleExplainDTO["trace"];
const result = (inputs: unknown[]): RuleExplainDTO => ({ trace, inputs, stored: 12, matchesStored: true }) as unknown as RuleExplainDTO;

describe("[rules] explain model", () => {
  test("an input's origin as text", () => {
    assert.equal(originText({ const: true }), "constant");
    assert.equal(originText({ column: "km", historyId: null, at: null, actorId: null, origin: null }), "column km");
    assert.equal(
      originText({ column: "km", historyId: "h", at: "2026-10-01T10:00:00Z", actorId: "u1", origin: "sync" }),
      "column km, set by sync, at 2026-10-01T10:00:00Z, by u1",
    );
    assert.equal(originText(null), "unknown origin");
    assert.equal(originText({}), "column ?");
  });

  test("hidden inputs are named and never valued", () => {
    const lines = explainInputs(
      result([
        { name: "km", value: 40, origin: { column: "km", historyId: null, at: null, actorId: null, origin: "user" } },
        { name: "salary", hidden: true },
        { name: "rate", value: 4.5, origin: { const: true } },
        "junk",
      ]),
    );
    assert.deepEqual(lines, [
      { name: "km", hidden: false, value: "40", origin: "column km, set by user" },
      { name: "salary", hidden: true },
      { name: "rate", hidden: false, value: "4.5", origin: "constant" },
    ]);
    // a hidden line carries nothing but its name, even if the payload had more
    assert.deepEqual(explainInputs(result([{ name: "salary", hidden: true, value: 999 }])), [{ name: "salary", hidden: true }]);
    assert.deepEqual(explainInputs({ inputs: "nope" } as unknown as RuleExplainDTO), []);
  });

  test("the trace is withheld when any input is hidden", () => {
    assert.equal(traceWithheld(result([{ name: "a", hidden: true }])), true);
    assert.equal(traceWithheld(result([{ name: "a", value: 1, origin: { const: true } }])), false);
    assert.equal(traceWithheld(null), false);
  });

  test("values as short text", () => {
    assert.equal(showValue(undefined), "");
    assert.equal(showValue("x"), '"x"');
    assert.equal(showValue(null), "null");
    assert.equal(showValue({ a: 1 }), '{"a":1}');
    assert.equal(showValue("y".repeat(300)).length, 160);
  });

  test("error codes as sentences", () => {
    assert.match(explainErrorText({ name: "PlatformHttpError", code: "hidden_column", status: 422, message: "x" }), /hidden from you/);
    assert.match(explainErrorText({ name: "PlatformHttpError", code: "not_found", status: 404, message: "x" }), /not found/);
    assert.match(explainErrorText({ name: "PlatformHttpError", code: "rate_limited", status: 429, message: "x" }), /Too many/);
    assert.equal(explainErrorText(new Error("boom")), "boom");
    assert.equal(explainErrorText(42), "The value could not be explained.");
  });

  test("a withheld trace keeps only rule, asOf, value and errors", () => {
    const rich = {
      rule: { key: "fuel", versionNo: 2 },
      asOf: "2026-10-01",
      value: 12,
      errors: [],
      nodes: [{ path: "a", text: "salary * 2", value: 987654 }],
      lines: [{ index: 0, amount: 987654 }],
      calls: [{ value: 987654 }],
    } as unknown as RuleExplainDTO["trace"];
    const hidden = { trace: rich, inputs: [{ name: "salary", hidden: true }] } as unknown as RuleExplainDTO;
    const out = visibleTrace(hidden);
    assert.deepEqual(Object.keys(out as object).sort(), ["asOf", "errors", "rule", "value"]);
    assert.ok(!JSON.stringify(out).includes("987654"));
    const open = { trace: rich, inputs: [{ name: "km", value: 1, origin: { const: true } }] } as unknown as RuleExplainDTO;
    assert.equal(visibleTrace(open), rich);
    assert.equal(visibleTrace(null), null);
  });

  test("a malformed trace is cut the same way", () => {
    const odd = { rule: "fare", asOf: "2026-01-01", value: 5, errors: [], nodes: [{ secret: 1 }], lines: ["x"], calls: [{ a: 1 }] };
    const dto = (inputs: unknown[]) => ({ inputs, trace: odd }) as unknown as RuleExplainDTO;
    assert.equal(visibleTrace(dto([{ name: "km", value: 1 }])), odd);
    assert.deepEqual(visibleTrace(dto([{ name: "km", value: 1 }, { name: "pay", hidden: true, value: 99 }])), { rule: "fare", asOf: "2026-01-01", value: 5, errors: [] });
    assert.equal(visibleTrace({ inputs: [] } as unknown as RuleExplainDTO), null);
  });
});
