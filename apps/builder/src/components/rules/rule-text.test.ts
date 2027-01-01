import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { calcColumnsOf, canRetire, diffText, errorMessage, parseSamples, publishErrorText, usageHref, archivedCallees } from "./rule-text.ts";

describe("[rules] parseSamples", () => {
  test("array, single object, and one object per line", () => {
    assert.deepEqual(parseSamples('[{"a":1},{"a":2}]'), { inputs: [{ a: 1 }, { a: 2 }] });
    assert.deepEqual(parseSamples('{"a":1}'), { inputs: [{ a: 1 }] });
    assert.deepEqual(parseSamples('{"a":1}\n\n{"a":2}\n'), { inputs: [{ a: 1 }, { a: 2 }] });
  });
  test("rejects empty, non-objects, bad JSON and more than 1000", () => {
    assert.ok("error" in parseSamples("  "));
    assert.ok("error" in parseSamples("[1,2]"));
    assert.ok("error" in parseSamples("[]"));
    assert.ok("error" in parseSamples("{oops"));
    assert.ok("error" in parseSamples(JSON.stringify(Array.from({ length: 1001 }, () => ({})))));
    assert.ok("inputs" in parseSamples(JSON.stringify(Array.from({ length: 1000 }, () => ({})))));
  });
});

describe("[rules] canRetire", () => {
  test("only a published version that starts after today", () => {
    assert.equal(canRetire({ status: "published", effectiveFrom: "2026-10-05" }, "2026-10-02"), true);
    assert.equal(canRetire({ status: "published", effectiveFrom: "2026-10-02" }, "2026-10-02"), false);
    assert.equal(canRetire({ status: "published", effectiveFrom: null }, "2026-10-02"), false);
    assert.equal(canRetire({ status: "retired", effectiveFrom: "2026-10-05" }, "2026-10-02"), false);
  });
});

describe("[rules] diffText", () => {
  test("empty for nothing", () => {
    assert.equal(diffText(null), "");
    assert.equal(diffText({ params: [], inputs: [], output: null, body: null } as never), "");
  });
  test("params, inputs, output and text body", () => {
    const t = diffText({
      params: [{ name: "p", before: 1, after: 2 }],
      inputs: [{ name: "i", before: null, after: "x" }],
      output: { before: "number", after: "string" },
      body: { kind: "text", before: "a\nb", after: "a\nc" },
    } as never);
    assert.equal(t, 'param p: 1 -> 2\ninput i: null -> "x"\noutput: "number" -> "string"\n- a\n- b\n+ a\n+ c');
  });
  test("row changes are one-based; an unchanged body adds nothing", () => {
    assert.equal(diffText({ body: { kind: "rows", changes: [{ index: 0, before: 1, after: 2 }] } } as never), "row 1: 1 -> 2");
    assert.equal(diffText({ body: { kind: "code", before: "x", after: "x" } } as never), "");
  });
});

describe("[rules] publishErrorText", () => {
  const err = (code: string, details?: unknown) => new PlatformHttpError(422, code as never, "m", details);
  test("four_eyes and invalid_effective_date", () => {
    assert.match(publishErrorText(err("four_eyes")).detail ?? "", /Another publisher must publish/);
    assert.equal(publishErrorText(err("invalid_effective_date", { min: "2026-11-01" })).detail, "The earliest date is 2026-11-01.");
    assert.equal(publishErrorText(err("invalid_effective_date")).detail, null);
  });
  test("tests_failed, invalid_definition, rule_callers_break, conflict", () => {
    assert.match(publishErrorText(err("tests_failed", { noTests: true })).detail ?? "", /at least one test/);
    assert.match(publishErrorText(err("tests_failed")).detail ?? "", /fail/);
    assert.deepEqual(publishErrorText(err("invalid_definition", { problems: [{ message: "bad" }] })).lines, ["bad"]);
    assert.deepEqual(publishErrorText(err("rule_callers_break", { callers: [{ kind: "column", path: "a.b" }] })).lines, ["column a.b"]);
    assert.equal(publishErrorText(err("conflict", { reason: "no_draft" })).detail, "The rule has no draft.");
  });
  test("unknown errors do not throw", () => {
    assert.equal(publishErrorText(new Error("x")).code, "unknown");
    assert.equal(publishErrorText(null).code, "unknown");
  });
});

describe("[rules] usageHref", () => {
  test("a rule links to its page, the rest to their section", () => {
    assert.equal(usageHref("/w/a", { consumerKind: "rule", consumerId: "r 1" }), "/w/a/rules/r%201");
    assert.equal(usageHref("/w/a", { consumerKind: "column", consumerId: "c" }), "/w/a/modules");
    assert.equal(usageHref("/w/a", { consumerKind: "sync", consumerId: "c" }), "/w/a/modules");
    assert.equal(usageHref("/w/a", { consumerKind: "workflow_version", consumerId: "c" }), "/w/a/workflows");
    assert.equal(usageHref("/w/a", { consumerKind: "form_version", consumerId: "c" }), "/w/a/forms");
    assert.equal(usageHref("/w/a", { consumerKind: "other" as never, consumerId: "c" }), "/w/a");
  });
});

describe("[rules] impact helpers", () => {
  test("calcColumnsOf keeps only columns calculated by this rule", () => {
    const cols = [{ key: "a", calc: { rule: "fuel" } }, { key: "b", calc: { rule: "other" } }, { key: "c" }, { key: "d", calc: null }, { key: "e", calc: { expression: {} } }];
    assert.deepEqual(calcColumnsOf(cols, "fuel").map((c) => c.key), ["a"]);
    assert.deepEqual(calcColumnsOf([], "fuel"), []);
  });
  test("errorMessage prefers the server's message", () => {
    assert.equal(errorMessage(new PlatformHttpError(429, "rate_limited", "Slow down: 6 per minute")), "Slow down: 6 per minute");
    assert.ok(errorMessage("weird").length > 0);
  });
});

describe("[rules] usageHref with owner", () => {
  const T = "11111111-1111-4111-8111-111111111111";
  test("deep links from the owner ids", () => {
    assert.equal(usageHref("/w/a", { consumerKind: "rule", consumerId: "x", owner: { ruleId: "r 2", ruleKey: "k" } }), "/w/a/rules/r%202");
    assert.equal(usageHref("/w/a", { consumerKind: "column", consumerId: "c", owner: { tableId: T, columnKey: "k" } }), `/w/a/tables/${T}?tab=columns`);
    assert.equal(usageHref("/w/a", { consumerKind: "sync", consumerId: "c", owner: { tableId: T, syncId: "s" } }), `/w/a/tables/${T}?tab=inflow`);
    assert.equal(usageHref("/w/a", { consumerKind: "workflow_version", consumerId: "v", owner: { workflowId: "wf" } }), "/w/a/workflows/wf");
    assert.equal(usageHref("/w/a", { consumerKind: "form_version", consumerId: "v", owner: { formId: "f" } }), "/w/a/forms/f");
  });
  test("falls back to the section list when the id is missing or owner is absent", () => {
    assert.equal(usageHref("/w/a", { consumerKind: "column", consumerId: "c", owner: {} }), "/w/a/modules");
    assert.equal(usageHref("/w/a", { consumerKind: "sync", consumerId: "c", owner: { syncId: "s" } }), "/w/a/modules");
    assert.equal(usageHref("/w/a", { consumerKind: "workflow_version", consumerId: "v", owner: {} }), "/w/a/workflows");
    assert.equal(usageHref("/w/a", { consumerKind: "form_version", consumerId: "v", owner: undefined }), "/w/a/forms");
    assert.equal(usageHref("/w/a", { consumerKind: "rule", consumerId: "r", owner: {} }), "/w/a/rules/r");
  });
});

describe("[rules] archivedCallees", () => {
  test("lists archived keys; tolerates a missing list", () => {
    assert.deepEqual(archivedCallees([{ key: "a", archived: false }, { key: "b", archived: true }]), ["b"]);
    assert.deepEqual(archivedCallees(undefined), []);
  });
});
