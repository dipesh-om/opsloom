import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EmitterInputSchema, PreCallSchema, TransformSchema } from "@wb/types";
import { callConditionPaths, callTokens, configInputs, connectorConfig, inputsFromText, issuesByField, mappingFrom, mergeRows, positionsAfterMove, postActionFrom, preCallFrom, previewPreCall, problemsByField, scopeIssues, splitOperation, textOfInput, transformsFrom } from "./pipeline-forms.ts";

const base = {
  key: "erp",
  operation: "mock.vendors",
  inputs: { q: "{{row.name}}" },
  map: { found: "$.total" },
  pass: { ">": [{ var: "calls.erp.found" }, 0] },
  message: "Vendor not in ERP",
};

describe("[builder-ui] pipeline forms", () => {
  test("pre-call defaults and limits", () => {
    const r = preCallFrom(base);
    assert.ok(r.ok && r.value.timeoutMs === 10000 && r.value.maxAgeMinutes === 10);
    assert.equal(PreCallSchema.safeParse(r.ok && r.value).success, true);
    assert.deepEqual(preCallFrom({ ...base, timeoutMs: 20000 }), { ok: false, errors: { timeoutMs: "At most 10000 ms" } });
  });

  test("pre-call needs a key, a connector.operation, a pass condition and a message", () => {
    const r = preCallFrom({ key: "Bad Key", operation: "nodot", inputs: {}, map: {}, message: " " });
    assert.ok(!r.ok);
    assert.deepEqual(Object.keys(r.errors).sort(), ["key", "message", "operation", "pass"]);
  });

  test("pre-call map paths start with $", () => {
    const r = preCallFrom({ ...base, map: { found: "total" } });
    assert.ok(!r.ok && r.errors.map);
  });

  test("connector post-action with write-back and retry", () => {
    const r = postActionFrom({ target: "connector", config: { operation: "mock.erp_create" }, writeBack: { erp_id: { column: "erp_id" } }, retry: { max: 3, backoff: "exponential", baseSeconds: 2 }, onFailure: { fireTransition: "erp_failed" } });
    assert.ok(r.ok && r.value.emitOn === "transition" && r.value.enabled === true && (r.value.writeBack!.erp_id as { column: string }).column === "erp_id");
    assert.equal(EmitterInputSchema.safeParse({ ...r.value, transitionKey: "submit" }).success, true);
  });

  test("connector post-action requires an operation", () => {
    assert.equal(postActionFrom({ target: "connector", config: {} }).ok, false);
    assert.deepEqual(postActionFrom({ target: "connector", config: { operation: " " } }), { ok: false, errors: { operation: "Pick an operation" } });
  });

  test("post-action defaults: no retry policy, no failure policy, no write-back", () => {
    const r = postActionFrom({ target: "connector", config: { operation: "mock.erp_create" } });
    assert.ok(r.ok);
    assert.deepEqual([r.value.retry, r.value.onFailure, r.value.writeBack, r.value.transform, r.value.condition, r.value.payloadMapping], [null, null, null, null, null, {}]);
  });

  test("retry limits", () => {
    const bad = postActionFrom({ target: "connector", config: { operation: "a.b" }, retry: { max: -1, backoff: "fixed", baseSeconds: -2 } });
    assert.ok(!bad.ok && bad.errors.retryMax && bad.errors.retryBase);
    const frac = postActionFrom({ target: "connector", config: { operation: "a.b" }, retry: { max: 1.5, backoff: "fixed", baseSeconds: 1 } });
    assert.ok(!frac.ok && frac.errors.retryMax);
  });

  test("an empty failure policy is null; notify roles and a fire transition are kept", () => {
    const empty = postActionFrom({ target: "connector", config: { operation: "a.b" }, onFailure: { notify: [] } });
    assert.ok(empty.ok && empty.value.onFailure === null);
    const kept = postActionFrom({ target: "connector", config: { operation: "a.b" }, onFailure: { notify: ["ops"], fireTransition: "failed" } });
    assert.ok(kept.ok && kept.value.onFailure?.notify?.[0] === "ops" && kept.value.onFailure.fireTransition === "failed");
  });

  test("a write-back row needs both a result field and a target", () => {
    const rows = [{ field: "", target: { column: "x" } }, { field: "a", target: { column: "" } }, { field: "ok", target: { run: "erp.id" } }];
    const r = mappingFrom(rows);
    assert.ok(!r.ok);
    assert.deepEqual(r.errors, { 0: "Enter the output name", 1: "Pick where it goes" });
    assert.deepEqual(mappingFrom([rows[2]]), { ok: true, value: { ok: { run: "erp.id" } } });
  });

  test("a mapping refuses one output written twice", () => {
    const r = mappingFrom([{ field: "a", target: { column: "x" } }, { field: "a", target: { column: "y" } }]);
    assert.ok(!r.ok && r.errors[1] === "This output is mapped twice");
  });

  test("transforms need a function and at least one mapped output; keys are unique", () => {
    const fn = { functionId: "f1", versionId: null, bindings: [] };
    const ok = transformsFrom([{ key: "t1", function: fn, map: { total: { column: "total" } } }]);
    assert.ok(ok.ok);
    assert.equal(TransformSchema.safeParse(ok.ok && ok.value[0]).success, true);
    const bad = transformsFrom([{ key: "t1", function: { ...fn, functionId: "" }, map: {} }, { key: "t1", function: fn, map: { a: { column: "a" } } }]);
    assert.ok(!bad.ok);
    assert.equal(bad.errors[0].function, "Pick a function");
    assert.equal(bad.errors[0].map, "Map at least one output");
    assert.equal(bad.errors[1].key, "Another transform has this key");
  });

  test("[rules] a rule transform needs a rule and complete inputs; it keeps its pin, asOf and place in the list", () => {
    const fn = { functionId: "f1", versionId: null, bindings: [] };
    const rule = { key: "refund", rule: "refund_amount", pin: 3, inputs: { km: { column: "km" }, city: { input: "city" }, extra: { expr: { "+": [{ var: "row.a" }, 1] } } }, asOf: { column: "trip_date" }, map: { amount: { column: "refund" } } };
    const ok = transformsFrom([{ key: "t1", function: fn, map: { total: { column: "total" } } }, rule]);
    assert.ok(ok.ok);
    assert.deepEqual(ok.value[1], rule);
    assert.equal(TransformSchema.safeParse(ok.value[1]).success, true);
    // no pin follows the version in force; no asOf is left out
    const follows = transformsFrom([{ key: "r", rule: "x", pin: null, inputs: {}, map: { a: { run: "a" } } }]);
    assert.ok(follows.ok);
    assert.deepEqual(follows.value[0], { key: "r", rule: "x", pin: null, inputs: {}, map: { a: { run: "a" } } });
    const bad = transformsFrom([
      { key: "r1", rule: "", pin: null, inputs: {}, map: {} },
      { key: "r2", rule: "x", pin: null, inputs: { km: { column: "" }, d: { link: "driver", column: "rate" } }, asOf: { run: "" }, map: { a: { run: "a" } } },
    ]);
    assert.ok(!bad.ok);
    assert.equal(bad.errors[0].rule, "Pick a rule");
    assert.equal(bad.errors[0].map, "Map at least one output");
    assert.equal(bad.errors[0].function, undefined);
    assert.equal(bad.errors[1].inputs, "Input km: pick where its value comes from");
    assert.equal(bad.errors[1].asOf, "Pick the date the rule runs as of");
    const linked = transformsFrom([{ key: "r", rule: "x", pin: null, inputs: { d: { link: "driver", column: "rate" } }, map: { a: { run: "a" } } }]);
    assert.ok(!linked.ok);
    assert.match(linked.errors[0].inputs, /linked row/);
  });

  test("tokens follow the engine's render roots per stage", () => {
    const src = {
      columns: [{ key: "name", deletedAt: null }, { key: "gone", deletedAt: "2020-01-01" }],
      runVariables: { type: "object", properties: { note: { type: "string" } } } as never,
      inputKeys: ["reason"],
      calls: [{ key: "erp", outputs: ["found"] }],
    };
    // API check inputs are rendered over row, input, run and actor.
    assert.deepEqual(callTokens({ ...src, stage: "pre_call" }), ["{{row.name}}", "{{input.reason}}", "{{run.context.note}}", "{{actor.id}}"]);
    // Post-action inputs are rendered over payload, run, row and calls.
    assert.deepEqual(callTokens({ ...src, stage: "post_action" }), ["{{row.name}}", "{{run.context.note}}", "{{calls.erp.found}}"]);
  });

  test("type issues are matched to mapping rows by field", () => {
    const by = issuesByField(
      [{ path: "writeBack.erp_id", expected: "number", message: "Expected number, got text" }, { path: "total", expected: "number", message: "bad" }, { path: "elsewhere", expected: "", message: "x" }],
      ["erp_id", "total", "none"],
    );
    assert.deepEqual(by, { erp_id: ["Type error: expected number: Expected number, got text"], total: ["Type error: expected number: bad"] });
  });

  test("preview maps the response and evaluates the pass condition (UX only)", () => {
    const p = preCallFrom(base);
    assert.ok(p.ok);
    const yes = previewPreCall(p.value, { row: {}, run: {}, input: {}, actor: {}, calls: {} }, { total: 3 });
    assert.deepEqual(yes, { mapped: { found: 3 }, passed: true });
    assert.deepEqual(previewPreCall(p.value, { row: {}, run: {}, input: {}, actor: {}, calls: {} }, { total: 0 }), { mapped: { found: 0 }, passed: false });
  });

  test("a pre-call refuses an operation that is not read-only", () => {
    const r = preCallFrom({ ...base, readOnly: false });
    assert.ok(!r.ok && /read-only|changes data/i.test(r.errors.operation));
    assert.ok(preCallFrom({ ...base, readOnly: true }).ok && preCallFrom({ ...base, readOnly: null }).ok);
  });

  test("a mapping refuses one target written by two outputs", () => {
    const r = mappingFrom([{ field: "a", target: { column: "x" } }, { field: "b", target: { column: "x" } }, { field: "c", target: { run: "x" } }]);
    assert.ok(!r.ok && r.errors[1] === "Another output is written to this target" && r.errors[2] === undefined);
  });

  test("non-string inputs keep their JSON type unless edited", () => {
    const orig = { limit: 5, flag: true, tags: ["a"], q: "{{row.name}}" };
    const texts = Object.fromEntries(Object.entries(orig).map(([k, v]) => [k, textOfInput(v)]));
    assert.deepEqual(inputsFromText(orig, texts), orig);
    assert.deepEqual(inputsFromText(orig, { ...texts, limit: "6", q: "" }), { limit: "6", flag: true, tags: ["a"] });
  });

  test("a connector post-action keeps its operation and inputs in config.inputs", () => {
    assert.deepEqual(connectorConfig({ keep: 1 }, "erp.create", { name: "{{row.name}}", n: 2 }), { keep: 1, operation: "erp.create", inputs: { name: "{{row.name}}", n: 2 } });
    assert.deepEqual(configInputs({ operation: "a.b", inputs: { x: 1 } }), { x: 1 });
    assert.deepEqual(configInputs({ operation: "a.b" }), {});
    assert.deepEqual(configInputs({ inputs: [1] }), {});
  });

  test("moving a card renumbers every card, also when all positions were 0", () => {
    const rows = [{ key: "a", position: 0 }, { key: "b", position: 0 }, { key: "c", position: 0 }];
    assert.deepEqual(positionsAfterMove(rows.map((r) => r.key), 2, -1), { order: ["a", "c", "b"], positions: { a: 0, c: 1, b: 2 } });
    assert.deepEqual(positionsAfterMove(["a", "b"], 0, -1), { order: ["a", "b"], positions: { a: 0, b: 1 } });
  });

  test("merging graph emitters keeps in-flight rows, aliases created ids and never duplicates", () => {
    let uid = 100;
    const next = () => uid++;
    const e1 = { id: "e1", position: 0 };
    const e2 = { id: "e2", position: 1 };
    // a card created in this session (row key new:1) whose POST answered e2 while the graph has not refetched yet
    const prev = [{ uid: 1, rowKey: "new:1", id: null, dto: null }, { uid: 2, rowKey: "e1", id: "e1", dto: e1 }];
    const created = new Map([["new:1", "e2"]]);
    const noGraph = mergeRows(prev, [e1], created, new Set(), next);
    assert.deepEqual(noGraph.map((r) => [r.rowKey, r.id]), [["new:1", "e2"], ["e1", "e1"]]);
    // the graph then arrives with e2: no extra row
    assert.equal(mergeRows(noGraph, [e1, e2], created, new Set(), next).length, 2);
    // a rebuilt list (remount) aliases e2 to its channel key
    assert.deepEqual(mergeRows([], [e1, e2], created, new Set(), next).map((r) => r.rowKey), ["e1", "new:1"]);
    // a create still in flight (no id yet) stays; a removed id stays out even if a stale graph has it
    const inflight = [{ uid: 5, rowKey: "new:5", id: null, dto: null }];
    assert.equal(mergeRows(inflight, [e1], new Map(), new Set(["e1"]), next).length, 1);
  });

  test("problems and issues are matched to the mapping row named in their path", () => {
    assert.deepEqual(problemsByField([{ path: "writeBack.city", message: "'x' is not a writable column" }, { path: "other", message: "n" }], ["city"]), { city: ["'x' is not a writable column"] });
  });

  test("issues are scoped to the transform their path names", () => {
    const issues = [{ path: "t1.total", expected: "number", message: "a" }, { path: "t2.total", expected: "number", message: "b" }];
    assert.deepEqual(scopeIssues(issues, "t1", ["t1", "t2"]).map((i) => i.message), ["a"]);
    // unscoped issues (no transform key in any path) apply to every transform
    assert.equal(scopeIssues([{ path: "total", expected: "", message: "c" }], "t1", ["t1", "t2"]).length, 1);
  });

  test("condition paths and operation split", () => {
    assert.deepEqual(callConditionPaths([{ key: "erp", outputs: ["found", "city"] }]).map((p) => p.path), ["calls.erp.found", "calls.erp.city"]);
    assert.deepEqual(splitOperation("mock.vendors"), { connector: "mock", operation: "vendors" });
    assert.deepEqual(splitOperation(""), { connector: "", operation: "" });
  });
});
