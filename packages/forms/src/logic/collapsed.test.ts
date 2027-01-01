import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FormSection } from "@wb/types";
import { chosenAfterErrors, collapsedLabel, isCollapsible, isEmptyValue, sectionOpen, startsOpen } from "./collapsed.ts";

const sec = (over: Partial<FormSection> = {}): FormSection => ({ id: "s2", title: "", description: null, columns: 1, visible_if: null, fields: [], ...over });

describe("[forms] collapsed sections", () => {
  test("collapsible only when filling a single-layout form drawn whole", () => {
    const c = sec({ collapsed: true });
    assert.equal(isCollapsible(c, { mode: "edit", layout: "single" }), true);
    assert.equal(isCollapsible(c, { mode: "read", layout: "single" }), false);
    assert.equal(isCollapsible(c, { mode: "edit", layout: "steps" }), false);
    assert.equal(isCollapsible(c, { mode: "edit", layout: "tabs" }), false);
    assert.equal(isCollapsible(c, { mode: "edit", layout: "single", sectionIds: ["s2"] }), false);
    assert.equal(isCollapsible(sec(), { mode: "edit", layout: "single" }), false);
    assert.equal(isCollapsible(sec({ collapsed: false }), { mode: "edit", layout: "single" }), false);
  });
  test("starts closed unless something inside needs the person", () => {
    assert.equal(startsOpen({ requiredEmpty: 0, errors: 0 }), false);
    assert.equal(startsOpen({ requiredEmpty: 1, errors: 0 }), true);
    assert.equal(startsOpen({ requiredEmpty: 0, errors: 2 }), true);
  });
  test("the label is the title or More options, with the field count", () => {
    assert.equal(collapsedLabel(sec({ title: "Costs" }), 3), "Costs (3)");
    assert.equal(collapsedLabel(sec(), 2), "More options (2)");
  });
  test("empty means nothing entered; false and 0 are entered values", () => {
    for (const v of [undefined, null, "", [], {}]) assert.equal(isEmptyValue(v), true);
    for (const v of [false, 0, "a", [1], { a: 1 }]) assert.equal(isEmptyValue(v), false);
  });
});

describe("[forms] collapsed sections, errors and choices", () => {
  test("an error opens a closed section, even one the person closed", () => {
    assert.equal(sectionOpen({ chosen: false, requiredEmpty: 0, errors: 1 }), true);
    assert.equal(sectionOpen({ chosen: undefined, requiredEmpty: 0, errors: 1 }), true);
  });

  test("without an error the person's choice wins, then the first-render rule", () => {
    assert.equal(sectionOpen({ chosen: false, requiredEmpty: 2, errors: 0 }), false);
    assert.equal(sectionOpen({ chosen: true, requiredEmpty: 0, errors: 0 }), true);
    assert.equal(sectionOpen({ chosen: undefined, requiredEmpty: 1, errors: 0 }), true);
    assert.equal(sectionOpen({ chosen: undefined, requiredEmpty: 0, errors: 0 }), false);
  });

  test("a section an error opened stays open once the error clears", () => {
    const next = chosenAfterErrors({ a: false }, ["a", "b"]);
    assert.deepEqual(next, { a: true, b: true });
    const same = { a: true };
    assert.equal(chosenAfterErrors(same, ["a"]), same);
    assert.equal(chosenAfterErrors(same, []), same);
  });
});
