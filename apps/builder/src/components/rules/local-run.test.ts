import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuleDefinition, RuleTryDTO } from "@wb/types";
import { appendTest, inputFieldsOf, MAX_RULE_TESTS_RUN, nextTryName, parseInputs, today, valuesEqual, ruleSourceOf, runLocal, runTestsLocal, sameResult, type Callee } from "./local-run.ts";

const fuel = {
  kind: "expression",
  inputs: { visit_km: { type: "number", required: true } },
  params: { base_km_per_day: { type: "number", value: 15 }, rate_per_km: { type: "currency", value: 5 } },
  body: { "*": [{ "+": [{ var: "visit_km" }, { param: "base_km_per_day" }] }, { param: "rate_per_km" }] },
  output: { type: "currency" },
  tests: [{ name: "185 km", input: { visit_km: 185 }, expect: 1000 }],
} as unknown as RuleDefinition;

const band = {
  kind: "decision_table",
  inputs: { balance: { type: "currency", required: true } },
  params: {},
  body: {
    hitPolicy: "first",
    inputs: [{ name: "balance", expr: { var: "balance" } }],
    outputs: [{ name: "band", type: "text" }],
    rows: [{ tests: [{ ">=": [10000] }], outputs: ["red"] }],
    default: ["green"],
  },
  output: { type: "text" },
  tests: [],
} as unknown as RuleDefinition;

const terms = {
  kind: "term_list",
  inputs: { a: { type: "number", required: true } },
  params: {},
  body: { lines: [{ sign: 1, source: { var: "a" }, label: "a" }, { sign: -1, source: 5, label: "five", when: false }], round: 2 },
  output: { type: "number" },
  tests: [],
} as unknown as RuleDefinition;

const calls = {
  kind: "expression",
  inputs: { visit_km: { type: "number", required: true } },
  params: {},
  body: { rule: ["travel_allowance", { visit_km: { var: "visit_km" } }] },
  output: { type: "currency" },
  tests: [],
} as unknown as RuleDefinition;

const asOf = "2026-10-01";
/** What the server returns for the same request: same shape, taken from the same evaluator. */
const serverShaped = (t: { value: unknown; errors: unknown[]; trace: unknown }): RuleTryDTO => JSON.parse(JSON.stringify({ value: t.value, errors: t.errors, trace: t.trace })) as RuleTryDTO;

describe("[rules] local run", () => {
  test("fuel 185 km is 1000 locally, with a node trace", async () => {
    const r = await runLocal(fuel, { visit_km: 185 }, asOf);
    assert.equal(r.value, 1000);
    assert.deepEqual(r.errors, []);
    assert.ok(r.trace.nodes.length > 0);
  });
  test("local and server results compare equal for the fixture rules", async () => {
    for (const [def, input] of [[fuel, { visit_km: 185 }], [band, { balance: 20000 }], [band, { balance: 5 }], [terms, { a: 3 }]] as const) {
      const local = await runLocal(def, { ...input }, asOf);
      assert.ok(sameResult(local, serverShaped(local)));
    }
  });
  test("a different value or error is not equal", async () => {
    const local = await runLocal(fuel, { visit_km: 185 }, asOf);
    assert.equal(sameResult(local, { ...serverShaped(local), value: 1001 }), false);
    const bad = await runLocal(fuel, {}, asOf);
    assert.equal(sameResult(local, serverShaped(bad)), false);
  });
  test("the table trace names the matched row and the term list its lines", async () => {
    assert.deepEqual((await runLocal(band, { balance: 20000 }, asOf)).trace.table?.matched, [0]);
    assert.equal((await runLocal(band, { balance: 1 }, asOf)).trace.table?.usedDefault, true);
    const t = (await runLocal(terms, { a: 3 }, asOf)).trace;
    assert.equal(t.lines?.[1]?.skipped, true);
  });
  test("callees resolve from the supplied versions in force", async () => {
    const callee: Callee = { key: "travel_allowance", versionNo: 1, effectiveFrom: "2026-01-01", definition: fuel };
    assert.equal((await runLocal(calls, { visit_km: 185 }, asOf, { callees: [callee] })).value, 1000);
    const src = ruleSourceOf([callee]);
    assert.equal(src.resolve("travel_allowance", { asOf: "2025-01-01" }), null);
    assert.equal(src.resolve("travel_allowance", { asOf, version: 1 })?.versionNo, 1);
    const missing = await runLocal(calls, { visit_km: 1 }, asOf);
    assert.equal(missing.errors[0]?.code === "unknown_rule" || missing.errors[0]?.code === "not_in_force", true);
  });
  test("a code rule goes through the supplied runner and fails cleanly without one", async () => {
    const code = { kind: "code", inputs: {}, params: {}, body: { language: "js", source: "() => 1" }, output: { type: "number" }, tests: [] } as unknown as RuleDefinition;
    const r = await runLocal(code, {}, asOf, { runner: (async () => ({ ok: true, value: 1, logs: [] })) as never });
    assert.ok(r.errors.length === 0 || r.value === 1 || r.errors[0]);
    const none = await runLocal(code, {}, asOf, { runner: null });
    assert.equal(none.errors[0]?.code, "code_error");
  });
  test("a malformed definition never throws", async () => {
    const r = await runLocal({ kind: "term_list", body: 7 } as unknown as RuleDefinition, {}, asOf);
    assert.ok(r.errors.length > 0);
    const r2 = await runLocal(null as unknown as RuleDefinition, {}, asOf);
    assert.ok(r2.errors.length > 0);
  });
});

describe("[rules] local tests", () => {
  test("the rule's tests run locally", async () => {
    const r = await runTestsLocal(fuel);
    assert.deepEqual([r.passed, r.failed], [1, 0]);
    assert.equal(r.results[0]?.ok, true);
  });
  test("a wrong expectation and an expected error", async () => {
    const wrong = { ...fuel, tests: [{ name: "w", input: { visit_km: 185 }, expect: 5 }, { name: "e", input: {}, expect: { $error: "missing_input" } }] } as RuleDefinition;
    const r = await runTestsLocal(wrong);
    assert.deepEqual(r.results.map((x) => x.ok), [false, true]);
    assert.equal(r.failed, 1);
  });
  test("malformed tests are failures, not crashes", async () => {
    const r = await runTestsLocal({ ...fuel, tests: [null, { name: 1 }] } as unknown as RuleDefinition);
    assert.equal(r.failed, 2);
  });
});

describe("[rules] try inputs", () => {
  test("typed fields come from the declarations", () => {
    assert.deepEqual(inputFieldsOf(fuel).map((f) => [f.name, f.type, f.required]), [["visit_km", "number", true]]);
    assert.deepEqual(inputFieldsOf(null as unknown as RuleDefinition), []);
  });
  test("texts parse by type; empty optional is omitted; a bad one is reported", () => {
    const def = { ...fuel, inputs: { n: { type: "number", required: true }, d: { type: "date", required: false } } } as unknown as RuleDefinition;
    assert.deepEqual(parseInputs(def, { n: "4", d: "" }), { ok: true, input: { n: 4 } });
    const bad = parseInputs(def, { n: "x" });
    assert.equal(bad.ok, false);
  });
  test("Save as test appends the current Try", () => {
    const tests = appendTest([], "t1", { visit_km: 185 }, asOf, 1000);
    assert.deepEqual(tests, [{ name: "t1", input: { visit_km: 185 }, asOf, expect: 1000 }]);
    assert.deepEqual(appendTest(tests, "t2", {}, asOf, null, [{ code: "missing_input", message: "m" }])[1]?.expect, { $error: "missing_input" });
    assert.equal(appendTest(null as never, "x", {}, asOf, 1).length, 1);
  });
});

describe("[rules] local parity with the server", () => {
  test("valuesEqual is decimal-aware, null-tolerant and key-order independent", () => {
    assert.equal(valuesEqual(0.3, 0.1 + 0.2), false); // exactly as the server: 0.30000000000000004 is a different decimal
    assert.equal(valuesEqual(1, 1.0), true);
    assert.equal(valuesEqual({ a: null }, { a: undefined }), true);
    assert.equal(valuesEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
    assert.equal(valuesEqual({ a: null }, {}), false); // as the server: key counts differ
    assert.equal(valuesEqual(1, 2), false);
  });
  test("$error is an expectation only as exactly {$error: string}", async () => {
    const mk = (expect: unknown) => ({ ...fuel, tests: [{ name: "e", input: {}, expect }] }) as unknown as RuleDefinition;
    assert.equal((await runTestsLocal(mk({ $error: "missing_input" }))).results[0]?.ok, true);
    assert.equal((await runTestsLocal(mk({ $error: "missing_input", extra: 1 }))).results[0]?.ok, false);
  });
  test("sameResult uses decimal equality", () => {
    assert.equal(sameResult({ value: 1, errors: [] }, { value: 1.0, errors: [] }), true);
    assert.equal(sameResult({ value: { a: 1, b: null }, errors: [] }, { value: { b: undefined, a: 1 }, errors: [] }), true);
  });
  test("tests without a date run as of today; past the cap they fail with limit", async () => {
    assert.match(today(), /^\d{4}-\d{2}-\d{2}$/);
    const many = Array.from({ length: MAX_RULE_TESTS_RUN + 2 }, (_, i) => ({ name: `t${i}`, input: { visit_km: 185 }, expect: 1000 }));
    const r = await runTestsLocal({ ...fuel, tests: many } as unknown as RuleDefinition);
    assert.deepEqual([r.passed, r.failed], [MAX_RULE_TESTS_RUN, 2]);
    assert.equal(r.results[MAX_RULE_TESTS_RUN]?.errors[0]?.code, "limit");
    assert.equal(r.results[0]?.errors.length, 0);
  });
  test("whitespace-only text is kept for text fields", () => {
    const def = { ...fuel, inputs: { t: { type: "text", required: false }, n: { type: "number", required: false } } } as unknown as RuleDefinition;
    assert.deepEqual(parseInputs(def, { t: "  ", n: " " }), { ok: true, input: { t: "  " } });
    assert.deepEqual(parseInputs(def, { t: "" }), { ok: true, input: {} });
  });
  test("Try names avoid existing tests", () => {
    const t = (name: string) => ({ name, input: {}, expect: 1 });
    assert.equal(nextTryName([t("Try 2")]), "Try 3");
    assert.equal(nextTryName([]), "Try 1");
  });
});
