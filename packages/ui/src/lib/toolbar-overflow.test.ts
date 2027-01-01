import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { collapsedIds, partitionToolbarItems, TOOLBAR_NARROW_BELOW } from "./toolbar-overflow.ts";

describe("[builder-ui] toolbar priority overflow", () => {
  const items = [
    { id: "filter", priority: 1 as const },
    { id: "sort", priority: 2 as const },
    { id: "export", priority: 3 as const },
  ];

  test("wide toolbar collapses nothing", () => assert.deepEqual(collapsedIds(items, 900), []));
  test("under the priority-2 tier only priority 2 collapses (3 stays longest)", () => assert.deepEqual(collapsedIds(items, 700), ["sort"]));
  test("under the priority-3 tier both collapse, priority 1 never", () => assert.deepEqual(collapsedIds(items, 300), ["sort", "export"]));
  test("the thresholds are exclusive: exactly 720 / 600 keep the item", () => {
    assert.deepEqual(collapsedIds(items, 720), []);
    assert.deepEqual(collapsedIds(items, 719), ["sort"]);
    assert.deepEqual(collapsedIds(items, 600), ["sort"]);
    assert.deepEqual(collapsedIds(items, 599), ["sort", "export"]);
  });
  test("the narrow-search tier is the priority-3 tier, so a 540px phone gets both the collapse and the narrower search", () => {
    assert.equal(TOOLBAR_NARROW_BELOW, 600);
    assert.deepEqual(collapsedIds(items, 540), ["sort", "export"]);
  });
  test("no items, a negative width and a custom tier table", () => {
    assert.deepEqual(collapsedIds([], 300), []);
    assert.deepEqual(collapsedIds(items, -5), []);
    assert.deepEqual(collapsedIds(items, 300, { 2: 200, 3: 400 }), ["export"]);
  });
  test("at a 375px phone only priority 1 stays in the bar", () => assert.deepEqual(collapsedIds(items, 375 - 24), ["sort", "export"]));
  test("an unmeasured toolbar collapses nothing", () => assert.deepEqual(collapsedIds(items, 0), []));
  test("partition keeps the order and puts collapsed items in the menu", () => {
    const r = partitionToolbarItems(items, 600);
    assert.deepEqual(r.inBar.map((i) => i.id), ["filter", "export"]);
    assert.deepEqual(r.inMenu.map((i) => i.id), ["sort"]);
    assert.deepEqual(partitionToolbarItems(items, 0).inMenu, []);
  });
  test("partition honours custom tiers", () => {
    const r = partitionToolbarItems(items, 600, { 2: 900, 3: 900 });
    assert.deepEqual(r.inBar.map((i) => i.id), ["filter"]);
    assert.deepEqual(r.inMenu.map((i) => i.id), ["sort", "export"]);
  });
});
