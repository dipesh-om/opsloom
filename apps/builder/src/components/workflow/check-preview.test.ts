import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FunctionRef, NamedCheck, RunFunctionResult } from "@wb/types";
import { checkFrom, functionRunPath, checksFrom, fixturesFor, functionCheckFailure, parseSample, previewChecks } from "./check-preview.ts";

const checks: NamedCheck[] = [
  { key: "amount_pos", label: "Amount", rule: { ">": [{ var: "row.amount" }, 0] }, message: "Amount must be positive", severity: "block" },
  { key: "has_vendor", label: "Vendor", rule: { "!!": { var: "row.vendor" } }, message: "Pick a vendor", severity: "block" },
  { key: "big", label: "Big", rule: { "<": [{ var: "row.amount" }, 100000] }, message: "Large amount", severity: "warn" },
];
const sample = (over: Record<string, object> = {}) => ({ row: {}, run: {}, input: {}, actor: {}, calls: {}, ...over });
const fnRef: FunctionRef = { functionId: "f1", versionId: null, bindings: [] };

describe("[builder-ui] check preview", () => {
  test("returns every blocking failure together", () =>
    assert.deepEqual(previewChecks(checks, sample({ row: { amount: 0 } })).map((f) => f.key), ["amount_pos", "has_vendor"]));

  test("warnings are reported with severity warn", () =>
    assert.deepEqual(previewChecks(checks, sample({ row: { amount: 200000, vendor: "v1" } })), [{ key: "big", message: "Large amount", severity: "warn" }]));

  test("a check has exactly one of rule and function", () => {
    assert.deepEqual(checkFrom({ key: "x", label: "X", message: "m", severity: "block" }), { ok: false, errors: { rule: "Add a rule or pick a function" } });
    assert.equal(checkFrom({ key: "x", label: "X", message: "m", severity: "block", rule: true, function: fnRef }).ok, false);
  });

  test("function checks are not evaluated locally", () => {
    const fn: NamedCheck = { key: "f", label: "F", function: fnRef, message: "m", severity: "block" };
    assert.deepEqual(previewChecks([fn], sample()), []);
  });

  test("a valid check keeps its rule; the key must be a snake_case key", () => {
    const ok = checkFrom({ key: "amount_pos", label: "Amount", message: "m", severity: "warn", rule: { "==": [1, 1] } });
    assert.deepEqual(ok, { ok: true, value: { key: "amount_pos", label: "Amount", message: "m", severity: "warn", rule: { "==": [1, 1] } } });
    assert.deepEqual(checkFrom({ key: "Bad Key", label: "X", message: "m", severity: "block", rule: true }), { ok: false, errors: { key: "Use lowercase letters, digits and underscores, starting with a letter" } });
  });

  test("a check needs a message shown when it fails", () =>
    assert.deepEqual(checkFrom({ key: "x", label: "X", message: " ", severity: "block", rule: true }), { ok: false, errors: { message: "Enter the message people see when it fails" } }));
});

describe("[builder-ui] check list", () => {
  const ok = { label: "L", message: "m", severity: "block" as const, rule: true };

  test("a function check needs a function picked", () =>
    assert.deepEqual(checkFrom({ key: "f", label: "F", message: "m", severity: "block", function: { functionId: "", versionId: null, bindings: [] } }), {
      ok: false,
      errors: { function: "Pick a function" },
    }));

  test("the list is valid only when every check is and keys are unique; errors are by position", () => {
    assert.deepEqual(checksFrom([{ ...ok, key: "a" }, { ...ok, key: "b" }]).ok, true);
    assert.deepEqual(checksFrom([{ ...ok, key: "a" }, { ...ok, key: "a" }]), {
      ok: false,
      errors: { 0: { key: "Another check has this key" }, 1: { key: "Another check has this key" } },
    });
    assert.deepEqual(checksFrom([{ ...ok, key: "a" }, { ...ok, key: "B", rule: undefined }]), {
      ok: false,
      errors: { 1: { key: "Use lowercase letters, digits and underscores, starting with a letter", rule: "Add a rule or pick a function" } },
    });
  });
});

describe("[builder-ui] function check fixtures", () => {
  const sampleRoots = { row: { amount: 1 }, run: { state: "s" }, input: { why: "x" }, actor: { id: "u" }, calls: { erp: { ok: 1 } } };
  test("bindings named like the engine's roots get the sample's root; form bindings get the input", () =>
    assert.deepEqual(
      fixturesFor(
        [
          { name: "current", kind: "row" },
          { name: "who", kind: "actor" },
          { name: "answers", kind: "form" },
          { name: "vendor", kind: "lookup" },
        ],
        sampleRoots,
      ),
      { current: { amount: 1 }, who: { id: "u" }, answers: { why: "x" } },
    ));
});

describe("[builder-ui] function check preview", () => {
  const check: NamedCheck = { key: "f", label: "Credit", function: fnRef, message: "Over limit", severity: "block" };
  const run = (r: Partial<RunFunctionResult>): RunFunctionResult => ({ ok: true, durationMs: 1, ...r });

  test("ok:true passes; ok:false fails with the function's message and severity", () => {
    assert.equal(functionCheckFailure(check, run({ output: { ok: true } })), null);
    assert.deepEqual(functionCheckFailure(check, run({ output: { ok: false, message: "Too high", severity: "warn" } })), { key: "f", message: "Too high", severity: "warn" });
    assert.deepEqual(functionCheckFailure(check, run({ output: { ok: false } })), { key: "f", message: "Over limit", severity: "block" });
  });

  test("a result of the wrong shape is a blocking failure", () => {
    for (const output of [null, "yes", 1, {}, { ok: "true" }]) {
      assert.deepEqual(functionCheckFailure(check, run({ output })), { key: "f", message: 'Check "Credit" returned an unexpected result', severity: "block" });
    }
  });

  test("a function error is a blocking failure that says it could not run", () =>
    assert.deepEqual(functionCheckFailure(check, run({ ok: false, error: { code: "function_error", message: "boom" } })), {
      key: "f",
      message: 'Check "Credit" could not run: boom',
      severity: "block",
    }));
});

describe("[builder-ui] check preview sample", () => {
  test("parses the five roots and defaults the missing ones to {}", () =>
    assert.deepEqual(parseSample('{"row":{"amount":0}}'), { ok: true, value: { row: { amount: 0 }, run: {}, input: {}, actor: {}, calls: {} } }));

  test("refuses text that is not a JSON object", () => {
    assert.equal(parseSample("{oops").ok, false);
    assert.equal(parseSample("[1]").ok, false);
    assert.equal(parseSample('{"row": 3}').ok, false);
  });
});

describe("[builder-ui] function routes", () => {
  test("run lives under the workspace", () => {
    assert.equal(functionRunPath("w1"), "/v1/workspaces/w1/functions/run");
  });
});
