import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { modulesByPosition, moduleColor } from "./module-default.ts";

describe("[ops-ui] module defaults", () => {
  test("a module's own colour wins; otherwise the four category colours repeat by position", () => {
    assert.equal(moduleColor("#ff00aa", 2), "#ff00aa");
    assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => moduleColor(null, i)), ["var(--category-1)", "var(--category-2)", "var(--category-3)", "var(--category-4)", "var(--category-1)", "var(--category-2)"]);
    assert.equal(moduleColor("", -1), "var(--category-1)");
    assert.equal(moduleColor(undefined, 1.7), "var(--category-2)");
  });

  test("modules are listed by position without touching the input, so a module's index (its colour) is its place in the sidebar", () => {
    const input = [{ id: "c", position: 3 }, { id: "a", position: 1 }, { id: "b", position: 2 }];
    assert.deepEqual(modulesByPosition(input).map((m) => m.id), ["a", "b", "c"]);
    assert.deepEqual(input.map((m) => m.id), ["c", "a", "b"]);
  });
});
