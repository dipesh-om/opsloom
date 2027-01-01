import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { appearancePatch, iconLabel, isOfferedColour, isOfferedIcon, moduleIconChoices, MODULE_COLOURS } from "./module-appearance.ts";

describe("[builder-ui] module appearance", () => {
  test("only changed fields are sent, so untouched custom values survive", () => {
    assert.deepEqual(appearancePatch({ icon: "🚚", color: "#ff00aa" }, { icon: "🚚", color: "#ff00aa" }), {});
    assert.deepEqual(appearancePatch({ icon: "🚚", color: "#ff00aa" }, { icon: "wrench", color: "#ff00aa" }), { icon: "wrench" });
    assert.deepEqual(appearancePatch({ icon: null, color: null }, { icon: null, color: "var(--category-2)" }), { color: "var(--category-2)" });
    assert.deepEqual(appearancePatch({ icon: "wrench", color: "var(--category-1)" }, { icon: null, color: null }), { icon: null, color: null });
  });

  test("the picker offers the allow-listed icons and the four category colours", () => {
    assert.ok(moduleIconChoices().includes("wrench"));
    assert.deepEqual([...moduleIconChoices()].sort(), moduleIconChoices());
    assert.equal(isOfferedIcon("wrench"), true);
    assert.equal(isOfferedIcon("🚚"), false);
    assert.equal(isOfferedIcon(null), false);
    assert.equal(isOfferedColour("var(--category-3)"), true);
    assert.equal(isOfferedColour("#ff00aa"), false);
    assert.equal(isOfferedColour(null), false);
    assert.deepEqual([...MODULE_COLOURS], [1, 2, 3, 4].map((n) => `var(--category-${n})`));
  });

  test("an icon reads as words, not as its id", () => {
    assert.equal(iconLabel("bar-chart"), "Bar chart");
    assert.equal(iconLabel("wrench"), "Wrench");
    assert.equal(iconLabel("message-square"), "Message square");
  });
});
