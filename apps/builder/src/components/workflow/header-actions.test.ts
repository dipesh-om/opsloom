import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { collapsedIds } from "@wb/ui/lib/toolbar-overflow";
import { ALWAYS_IN_MORE, HEADER_COLLAPSE_BELOW, headerPriority } from "./header-actions.ts";

describe("[builder-ui] the canvas header keeps its main actions", () => {
  test("Test, Publish and the draft action always stay; Validate stays above a phone; the other nine go under More", () => {
    for (const id of ["test", "publish", "draft"]) assert.equal(headerPriority(id), 1);
    assert.equal(headerPriority("validate"), 2);
    assert.deepEqual([...ALWAYS_IN_MORE].sort(), ["add-state", "add-transition", "copy", "export", "history", "paste", "runs", "save-template", "sla"]);
    for (const id of ALWAYS_IN_MORE) assert.equal(headerPriority(id), 3);
    assert.equal(headerPriority("something-new"), 3);
  });

  test("priority 3 is in the menu at every measured width; Validate only on a phone", () => {
    const items = ["test", "validate", "publish", "draft", ...ALWAYS_IN_MORE].map((id) => ({ id, priority: headerPriority(id) }));
    const more = [...ALWAYS_IN_MORE].sort();
    for (const width of [600, 1040, 1440, 3840]) assert.deepEqual([...collapsedIds(items, width, HEADER_COLLAPSE_BELOW)].sort(), more);
    assert.deepEqual([...collapsedIds(items, 375, HEADER_COLLAPSE_BELOW)].sort(), [...more, "validate"].sort());
  });
});

describe("[builder-ui] Test folds under More on a phone only", () => {
  test("Test is priority 1 from 768 and priority 2 below it, so it folds only in a header under 600px", async () => {
    const { testPriority } = await import("./header-actions.ts");
    assert.equal(testPriority(false), 1);
    assert.equal(testPriority(true), 2);
    for (const [isMobile, header, folded] of [[false, 536, false], [false, 588, false], [true, 700, false], [true, 599, true], [true, 360, true]] as const) {
      const items = [{ id: "test", priority: testPriority(isMobile) }, { id: "draft", priority: 1 as const }];
      assert.equal(collapsedIds(items, header, HEADER_COLLAPSE_BELOW).includes("test"), folded, `Test @header ${header} mobile=${isMobile}`);
    }
  });
});
