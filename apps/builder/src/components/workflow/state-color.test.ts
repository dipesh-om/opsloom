import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { colorAfterKindChange, suggestedStateColor } from "./state-color.ts";

describe("[builder-ui] state colour suggestions", () => {
  test("each kind has its suggestion", () => {
    assert.deepEqual((["initial", "normal", "final", "error"] as const).map(suggestedStateColor), ["#64748b", "#2563eb", "#16a34a", "#dc2626"]);
  });

  test("a kind change re-suggests only an untouched colour", () => {
    assert.equal(colorAfterKindChange("normal", "final", "#2563eb"), "#16a34a");
    assert.equal(colorAfterKindChange("normal", "error", null), "#dc2626");
    assert.equal(colorAfterKindChange("normal", "error", "#2563EB"), "#dc2626");
    assert.equal(colorAfterKindChange("normal", "final", "#9333ea"), "#9333ea");
    assert.equal(colorAfterKindChange("final", "normal", "#d97706"), "#d97706");
  });
});
