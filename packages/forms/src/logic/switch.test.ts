import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LOGIC_OPERATORS_V2, evaluate } from "@wb/logic";
import { evalLogic, LOGIC_OPERATORS, SCOPE_LOGIC_OPERATORS, passes, resolvePath, renderText } from "./logic.ts";
import { unknownLogicOps, unknownScopeOps } from "./schema.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

// Task 66: @wb/forms/logic runs on @wb/logic legacy mode.
describe("[forms] logic runs on @wb/logic legacy mode", () => {
  test("evalLogic equals evaluate(..., legacy) and uses exact decimals", () => {
    const rule = { "+": [0.1, 0.2] };
    assert.equal(evalLogic(rule, {}), 0.3);
    assert.equal(evalLogic(rule, {}), evaluate(rule, {}, { mode: "legacy" }).value);
  });
  test("LOGIC_OPERATORS is the superset allowlist without rule and param", () => {
    assert.deepEqual([...LOGIC_OPERATORS], LOGIC_OPERATORS_V2.filter((o) => o !== "rule" && o !== "param"));
    assert.deepEqual(unknownLogicOps({ ceil: [{ var: "a" }] }), []);
    assert.deepEqual(unknownLogicOps({ foo: [] }), ["foo"]);
  });
  test("an unsupported operator still throws, with the old message", () => {
    assert.throws(() => evalLogic({ foo: [1] }, {}), /Unsupported rule operator "foo"\./);
  });
  test("passes and resolvePath keep their contracts", () => {
    assert.equal(passes(null, {}), true);
    assert.equal(passes({ "<": [{ var: "a" }, 5] }, { a: 3 }), true);
    assert.equal(resolvePath({ a: { b: 2 } }, "$.a.b"), 2);
    assert.equal(renderText("x {{a.b}}", { a: { b: 2 } }), "x 2");
  });
});

describe("[forms] review fix 1: access conditions keep the old operator allowlist", () => {
  test("SCOPE_LOGIC_OPERATORS is the old 26", () => {
    assert.equal(SCOPE_LOGIC_OPERATORS.length, 26);
  });
  test("days_between, param, rule, ceil... are unknown to unknownScopeOps", () => {
    for (const op of ["days_between", "param", "rule", "ceil", "map"]) {
      assert.deepEqual(unknownScopeOps({ and: [{ [op]: [1] }] }), [op], op);
    }
    assert.deepEqual(unknownScopeOps({ and: [{ "==": [{ var: "row.a" }, 1] }, { in: [1, [1]] }] }), []);
  });
});

describe("[forms] review fix 2: legacy mode has no new null where the old code computed a value", () => {
  const big = "x".repeat(200 * 1024);
  const rows: [string, unknown, unknown][] = [
    ["200 KB text under !!", { "!!": { var: "t" } }, { t: big }],
    ["200 KB text under !=", { "!=": [{ var: "t" }, "a"] }, { t: big }],
    ["list over 10,000 items under in", { in: [9999, { var: "l" }] }, { l: Array.from({ length: 12000 }, (_, i) => i) }],
    ["70-deep !!", Array.from({ length: 70 }).reduce<unknown>((acc) => ({ "!!": acc }), 1), {}],
    ['var "" of a 2 MB document', { var: "" }, { d: "y".repeat(2 * 1024 * 1024) }],
  ];
  for (const [name, rule, data] of rows) {
    test(name, () => {
      assert.notEqual(evalLogic(rule, data), null);
    });
  }
  test("an unsupported operator still throws the old message", () => {
    assert.throws(() => evalLogic({ "!!": { zzz: [1] } }, {}), (e: Error) => e.message === 'Unsupported rule operator "zzz".');
  });
});

describe("[forms] review fix 5: a doubling reduce stops cleanly", () => {
  test("reduce over 26 items doubling a shared value returns null (no crash, no out-of-memory)", () => {
    const rule = { reduce: [Array.from({ length: 26 }, (_, i) => i), [{ var: "accumulator" }, { var: "accumulator" }], 0] };
    assert.equal(passes(rule, {}), false);
    assert.equal(evalLogic(rule, {}), null);
  });
});

describe("[forms] review fix 3: rule and param stay unknown", () => {
  test("evalLogic throws for them, like the old evaluator", () => {
    for (const op of ["rule", "param"]) {
      const rule = { [op]: ["x"] };
      assert.throws(() => evalLogic(rule, {}), (e: Error) => e.message === `Unsupported rule operator "${op}".`);
    }
  });
  test("they are not in the allowlist", () => {
    assert.deepEqual(unknownLogicOps({ rule: ["x"] }), ["rule"]);
    assert.deepEqual(unknownLogicOps({ param: "x" }), ["param"]);
  });
});

describe("[forms] review fix 4: the logic import graph stays small", () => {
  // Follow static imports from the forms logic entry; none may reach @wb/functions or quickjs.
  test("no import of @wb/functions or quickjs is reachable from @wb/forms/logic", () => {
    const seen = new Set<string>();
    const bad: string[] = [];
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g)) {
        const spec = m[1];
        if (/^@wb\/functions|quickjs/.test(spec)) bad.push(`${file}: ${spec}`);
        else if (spec === "@wb/logic") bad.push(`${file}: imports the full @wb/logic entry`);
        else if (spec === "@wb/logic/eval") walk(resolve(HERE, "../../../logic/src/eval-entry.ts"));
        else if (spec.startsWith(".")) walk(resolve(dirname(file), spec));
      }
    };
    walk(join(HERE, "index.ts"));
    assert.deepEqual(bad, []);
    assert.ok(seen.size > 20, "the walk reached the evaluator");
  });
});

describe("[forms] review fix 6: text paths keep the old reader", () => {
  test("{{s.length}} on a text stays empty", () => {
    assert.equal(renderText("[{{s.length}}]", { s: "abc" }), "[]");
    assert.equal(renderText("[{{s.0}}]", { s: "abc" }), "[]");
    assert.equal(renderText("[{{l.length}}]", { l: [1, 2] }), "[]");
  });
});
