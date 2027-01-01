import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseCell, parseValue, printCell, printValue } from "./cell-text.ts";

const params = ["red"];
const parsed = (text: string) => {
  const r = parseCell(text, params);
  assert.ok(r.ok, text);
  return r.test;
};

describe("[rules] decision table cell text", () => {
  test("text to CellTest", () => {
    assert.deepEqual(parsed(">= 2000"), { ">=": [2000] });
    assert.deepEqual(parsed("<5000"), { "<": [5000] });
    assert.deepEqual(parsed("2000..4999.99"), { between: [2000, 4999.99] });
    assert.deepEqual(parsed("in (a, b)"), { in: [[{ var: "a" }, { var: "b" }]] });
    assert.deepEqual(parsed("empty"), { empty: [] });
    assert.equal(parsed("-"), null);
    assert.equal(parsed(""), null);
    assert.deepEqual(parsed("!= 3"), { "!=": [3] });
    assert.deepEqual(parsed("= 3"), { "==": [3] });
    assert.deepEqual(parsed("3"), { "==": [3] });
    assert.deepEqual(parsed('"x"'), { "==": ["x"] });
    assert.deepEqual(parsed(">= red * 2"), { ">=": [{ "*": [{ param: "red" }, 2] }] });
    assert.deepEqual(parsed("0..red"), { between: [0, { param: "red" }] });
  });

  test("CellTest to text and back is stable", () => {
    for (const text of [">= 2000", "< 5000", "2000..4999.99", "in (a, b)", "empty", "-", "<= 1", "> 1", "!= 3", "= 3", ">= red × 2", '= "x"']) {
      const t = parsed(text);
      const printed = printCell(t, params);
      assert.equal(printed, text);
      assert.deepEqual(parsed(printed), t);
    }
  });

  test("in with a non-array list expression, negatives, strings with .. and in, != with quotes", () => {
    for (const text of ["in xs", "in (a, b)", "in [1, 2]", '!= "a..b"', '= "in x"', '"a..b"', "-5..-1", ">= -5", '!= "x"', '= "in"']) {
      const t = parsed(text);
      assert.deepEqual(parsed(printCell(t, params)), t, text);
    }
    assert.deepEqual(parsed("in xs"), { in: [{ var: "xs" }] });
    assert.equal(printCell({ in: [{ var: "xs" }] } as never, params), "in xs");
    assert.deepEqual(parsed('"a..b"'), { "==": ["a..b"] });
    assert.deepEqual(parsed("-5..-1"), { between: [-5, -1] });
    assert.deepEqual(parsed('!= "x"'), { "!=": ["x"] });
  });

  test("errors carry a message", () => {
    for (const text of [">=", "1..", "in (a", "1 +"]) {
      const r = parseCell(text, params);
      assert.ok(!r.ok, text);
      assert.ok(r.message.length > 0);
    }
  });

  test("value cells", () => {
    const r = parseValue("1 + 2", params);
    assert.ok(r.ok);
    assert.deepEqual(r.expr, { "+": [1, 2] });
    assert.equal(printValue(r.expr, params), "1 + 2");
    assert.equal(printValue(null, params), "");
    assert.ok(!parseValue("(", params).ok);
  });
});

describe("[rules] printCell is total", () => {
  test("malformed cells print as raw JSON instead of throwing", () => {
    for (const bad of [5, "s", {}, { between: null }, { in: null }, { "==": null }, { "<": [] }, { "<": [1, 2] }, [1], { foo: [1] }]) {
      let out = "";
      assert.doesNotThrow(() => { out = printCell(bad as never, params); }, JSON.stringify(bad));
      assert.equal(out, JSON.stringify(bad));
    }
  });
});
