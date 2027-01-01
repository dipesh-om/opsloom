import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TypeSchema } from "@wb/types";
import { chooseFunctionVersion, FUNCTION_KEY_RE, jsonText, newTestCase, parseJsonText, reportFromDetails, reportSummary, typesRevision, withCase } from "./draft.ts";

const obj = (k: string): TypeSchema => ({ type: "object", "x-wb-type": "object", properties: { [k]: { type: "number", "x-wb-type": "number" } } });

describe("[builder-ui] function draft helpers", () => {
  test("the types revision changes with either schema and not with the code or the bindings", () => {
    const base = { inputSchema: obj("a"), outputSchema: obj("b") };
    assert.equal(typesRevision(base), typesRevision({ ...base }));
    assert.notEqual(typesRevision(base), typesRevision({ ...base, inputSchema: obj("c") }));
    assert.notEqual(typesRevision(base), typesRevision({ ...base, outputSchema: obj("c") }));
  });

  test("new cases get a free name", () => {
    assert.equal(newTestCase([]).name, "case 1");
    assert.equal(newTestCase([{ name: "case 2", input: {}, expect: {} }]).name, "case 3");
    assert.equal(newTestCase([{ name: "case 2", input: {}, expect: {} }, { name: "x", input: {}, expect: {} }]).name, "case 3");
  });

  test("withCase replaces or removes one case", () => {
    const t = [{ name: "a", input: 1, expect: 1 }, { name: "b", input: 2, expect: 2 }];
    assert.deepEqual(withCase(t, 1, { name: "c", input: 3, expect: 3 }).map((x) => x.name), ["a", "c"]);
    assert.deepEqual(withCase(t, 0, null).map((x) => x.name), ["b"]);
    assert.deepEqual(withCase(t, 5, null), t);
  });

  test("report summary", () => {
    assert.equal(reportSummary([{ ok: true }]), "1 passed");
    assert.equal(reportSummary([{ ok: true }, { ok: false }, { ok: false }]), "1 passed, 2 failed");
  });

  test("json text round trip; blank is no value; bad text is refused", () => {
    assert.deepEqual(parseJsonText(jsonText({ a: [1] })), { ok: true, value: { a: [1] } });
    assert.deepEqual(parseJsonText("  "), { ok: true, value: undefined });
    assert.deepEqual(parseJsonText("{"), { ok: false });
    assert.equal(jsonText(undefined), "");
  });

  test("the shown version: the requested number, else the draft, else the published one, else the newest", () => {
    const vs = [{ id: "a", version: 1 }, { id: "b", version: 2 }, { id: "c", version: 3 }];
    assert.equal(chooseFunctionVersion(vs, 1, "c", "b")?.id, "a");
    assert.equal(chooseFunctionVersion(vs, 9, "c", "b")?.id, "c");
    assert.equal(chooseFunctionVersion(vs, undefined, null, "b")?.id, "b");
    assert.equal(chooseFunctionVersion(vs, undefined, null, null)?.id, "c");
    assert.equal(chooseFunctionVersion([], undefined, null, null), undefined);
  });

  test("function keys", () => {
    assert.ok(FUNCTION_KEY_RE.test("score"));
    assert.ok(!FUNCTION_KEY_RE.test("Score"));
    assert.ok(!FUNCTION_KEY_RE.test("s"));
    assert.ok(!FUNCTION_KEY_RE.test("1abc"));
  });

  test("the report of a tests_failed error is read from its details", () => {
    const report = { ok: false, results: [{ name: "a", ok: false, durationMs: 1, diff: "score" }] };
    assert.deepEqual(reportFromDetails({ report }), report);
    assert.equal(reportFromDetails({ report: { ok: 1 } }), null);
    assert.equal(reportFromDetails(undefined), null);
    assert.equal(reportFromDetails({ report: { ok: false, results: [{ nope: 1 }] } })?.results.length, 0);
  });
});
