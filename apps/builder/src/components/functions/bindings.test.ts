import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Binding } from "@wb/types";
import { partitionBindings, parseBindingsJson, validateBindings, withKind } from "./bindings.ts";

describe("[builder-ui] function bindings", () => {
  test("query limit above 5000 is refused", () =>
    assert.deepEqual(validateBindings([{ name: "rows", kind: "query", table: "t", limit: 6000 }]), { 0: "At most 5000 rows" }));

  test("more than 10 query bindings are refused", () =>
    assert.ok(Object.keys(validateBindings(Array.from({ length: 11 }, (_, i) => ({ name: `q${i}`, kind: "query" as const, table: "t" })))).length > 0));

  test("exactly 10 query bindings are fine, the 11th is flagged", () => {
    const ten = Array.from({ length: 11 }, (_, i) => ({ name: `q${i}`, kind: "query" as const, table: "t" }));
    assert.deepEqual(validateBindings(ten.slice(0, 10)), {});
    assert.deepEqual(Object.keys(validateBindings(ten)), ["10"]);
  });

  test("lookup needs table, column and expression", () => {
    assert.ok(0 in validateBindings([{ name: "v", kind: "lookup", table: "t" }]));
    assert.deepEqual(validateBindings([{ name: "v", kind: "lookup", table: "t", column: "c", expr: "row.a" }]), {});
  });

  test("row, lookup and query need a table", () => {
    const errors = validateBindings([{ name: "a", kind: "row" }, { name: "b", kind: "query" }, { name: "c", kind: "actor" }]);
    assert.deepEqual(Object.keys(errors), ["0", "1"]);
  });

  test("names must be unique identifiers", () => {
    const errors = validateBindings([
      { name: "row", kind: "actor" },
      { name: "row", kind: "run" },
      { name: "1x", kind: "form" },
      { name: "", kind: "calls" },
      { name: "a-b", kind: "schema" },
    ]);
    assert.deepEqual(Object.keys(errors), ["1", "2", "3", "4"]);
  });

  test("limit must be a whole number of at least 1", () => {
    assert.ok(0 in validateBindings([{ name: "r", kind: "query", table: "t", limit: 0 }]));
    assert.ok(0 in validateBindings([{ name: "r", kind: "query", table: "t", limit: 1.5 }]));
  });

  test("bindings JSON parses to a list of bindings and reports the first problem", () => {
    const ok: Binding[] = [{ name: "row", kind: "row", table: "t" }];
    assert.deepEqual(parseBindingsJson(JSON.stringify(ok)), { ok: true, bindings: ok });
    assert.equal(parseBindingsJson("{").ok, false);
    assert.equal(parseBindingsJson("{}").ok, false);
    assert.equal(parseBindingsJson('[{"name":"a","kind":"bogus"}]').ok, false);
  });

  test("reserved words and prototype names are refused as binding names", () => {
    const names = ["class", "return", "await", "let", "null", "__proto__", "constructor", "prototype"];
    const errors = validateBindings(names.map((name) => ({ name, kind: "actor" as const })));
    assert.deepEqual(Object.keys(errors), names.map((_, i) => String(i)));
  });

  test("partitionBindings labels what it dropped so nothing vanishes silently", () => {
    const good: Binding = { name: "a", kind: "actor" };
    const { kept, dropped } = partitionBindings([good, { name: "class", kind: "run" }, 5]);
    assert.deepEqual(kept, [good]);
    assert.deepEqual(dropped, ['"class"', "unnamed"]);
  });

  test("changing the kind drops the fields the new kind does not use", () => {
    const lookup: Binding = { name: "v", kind: "lookup", table: "t", column: "c", expr: "row.a", limit: 3 };
    assert.deepEqual(withKind(lookup, "actor"), { name: "v", kind: "actor" });
    assert.deepEqual(withKind(lookup, "row"), { name: "v", kind: "row", table: "t" });
    assert.deepEqual(withKind({ name: "q", kind: "query", table: "t", limit: 9 }, "lookup"), { name: "q", kind: "lookup", table: "t" });
    assert.deepEqual(withKind({ name: "q", kind: "query", table: "t", limit: 9 }, "query"), { name: "q", kind: "query", table: "t", limit: 9 });
  });
});
