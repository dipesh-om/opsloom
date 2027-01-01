import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { compactLayout, effectiveRowHeight, endPinnedIds, hiddenUnderPinned, headerPinState, hiddenUnderPinnedEnd, lowPriorityHidden, MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH, pinnedFirst, resizeHandles, withoutFixed, handleZIndex, PINNED_HEADER_Z, handlePlacement } from "./layout.ts";

describe("[builder-ui] data grid layout", () => {
  test("the grid uses the shared table-contract bounds (72..480)", () => {
    assert.equal(MIN_COLUMN_WIDTH, 72);
    assert.equal(MAX_COLUMN_WIDTH, 480);
  });

  const col = (id: string, width: number, priority?: "low") => ({ id, header: id, width, ...(priority ? { priority } : {}) });
  const cols = [col("name", 300), col("a", 300, "low"), col("b", 300, "low"), col("c", 300)];
  const layout = cols.map((c) => ({ id: c.id }));

  test("low-priority columns go only when the visible columns would overflow", () => {
    assert.deepEqual(lowPriorityHidden(cols, layout, 1200, false), []);
    assert.deepEqual(lowPriorityHidden(cols, layout, 1199, false), ["a", "b"]);
  });
  test("showing all, or an unmeasured grid, hides nothing", () => {
    assert.deepEqual(lowPriorityHidden(cols, layout, 500, true), []);
    assert.deepEqual(lowPriorityHidden(cols, layout, undefined, false), []);
    assert.deepEqual(lowPriorityHidden(cols, layout, 0, false), []);
  });
  test("pinned and already-hidden columns are not counted as auto-hidden", () => {
    const l = [{ id: "name" }, { id: "a", pinned: true }, { id: "b", hidden: true }, { id: "c" }];
    assert.deepEqual(lowPriorityHidden(cols, l, 400, false), []);
  });
  test("reserved width (the select column) counts toward overflow", () => {
    assert.deepEqual(lowPriorityHidden(cols, layout, 1200, false, 36), ["a", "b"]);
  });
  test("widths are clamped to the contract before summing", () => {
    const wide = [col("x", 5000), col("y", 100, "low")];
    assert.deepEqual(lowPriorityHidden(wide, wide.map((c) => ({ id: c.id })), 579, false), ["y"], "480 + 100 = 580, not 5100");
    assert.deepEqual(lowPriorityHidden(wide, wide.map((c) => ({ id: c.id })), 580, false), []);
    assert.deepEqual(lowPriorityHidden(wide, wide.map((c) => ({ id: c.id })), 579, true), []);
  });

  test("a fine pointer keeps the requested row height; a coarse pointer makes it at least 44 px (what a group box must size to)", () => {
    assert.equal(effectiveRowHeight(32, false), 32);
    assert.equal(effectiveRowHeight(32, true), 44);
    assert.equal(effectiveRowHeight(56, true), 56);
  });

  test("a cell left of the pinned edge is scrolled back by the part that is hidden", () => {
    assert.equal(hiddenUnderPinned(232, 428), 196); // the M1 case: cell x 232 under a pinned edge at 428
    assert.equal(hiddenUnderPinned(428, 428), 0);
    assert.equal(hiddenUnderPinned(600, 428), 0);
  });

  test("display order puts the pinned columns first, in their pinned order, so a cell index and a column index agree", () => {
    const ids = ["a", "b", "c", "d"].map((id) => ({ id }));
    assert.deepEqual(pinnedFirst(ids, ["c"]).map((c) => c.id), ["c", "a", "b", "d"]); // pinning the third column: ArrowRight from it must not land on "a"'s menu
    assert.deepEqual(pinnedFirst(ids, ["d", "b"]).map((c) => c.id), ["d", "b", "a", "c"]);
    assert.deepEqual(pinnedFirst(ids, []).map((c) => c.id), ["a", "b", "c", "d"]);
    assert.deepEqual(pinnedFirst(ids, ["c"], ["a"]).map((c) => c.id), ["c", "b", "d", "a"]); // an end pin is drawn last
    assert.deepEqual(pinnedFirst(ids, ["gone"]).map((c) => c.id), ["a", "b", "c", "d"]); // a pinned id with no column is ignored
  });
  test("an end pin is asked for apart from the layout: only a shown, unfrozen column of the layout takes it, and the layout is not touched", () => {
    const layout = [{ id: "a" }, { id: "b", pinned: true }, { id: "c", hidden: true }, { id: "d" }, { id: "e" }];
    const before = JSON.stringify(compactLayout(layout));
    assert.deepEqual(endPinnedIds(layout, new Set(), ["d"]), ["d"]);
    assert.deepEqual(endPinnedIds(layout, new Set(), ["b"]), [], "frozen on the left by the user: no right pin");
    assert.deepEqual(endPinnedIds(layout, new Set(), ["c"]), [], "hidden by the user: nothing to pin");
    assert.deepEqual(endPinnedIds(layout, new Set(["d"]), ["d"]), [], "hidden by the grid for want of room");
    assert.deepEqual(endPinnedIds(layout, new Set(), ["nope"]), [], "not a column of this grid");
    assert.deepEqual(endPinnedIds(layout, new Set(), undefined), []);
    assert.equal(JSON.stringify(compactLayout(layout)), before, "what a saved layout would hold is the same with or without the pin");
  });

  test("arrow-key order with an end pin: the end-pinned column is last, after the start-pinned and the rest", () => {
    const ids = ["sel", "a", "b", "c", "d"].map((id) => ({ id }));
    assert.deepEqual(pinnedFirst(ids, ["sel"], ["b"]).map((c) => c.id), ["sel", "a", "c", "d", "b"]);
  });

  test("a cell under the end-pinned column is scrolled clear of it, and one already clear is left alone", () => {
    assert.equal(hiddenUnderPinnedEnd(950, 900), 50); // the cell's right edge is 50px under a column pinned from 900
    assert.equal(hiddenUnderPinnedEnd(900, 900), 0);
    assert.equal(hiddenUnderPinnedEnd(400, 900), 0);
  });
  test("a column pinned at the right is sticky but not frozen: only a left freeze shows the pin icon and the Unpin / Pin left menu item", () => {
    assert.deepEqual(headerPinState("start"), { sticky: true, frozen: true });
    assert.deepEqual(headerPinState("end"), { sticky: true, frozen: false }, "no Unpin item that would save the user's layout for a pin they did not make");
    assert.deepEqual(headerPinState(false), { sticky: false, frozen: false });
  });

  test("a cell wider than the room between the pinned columns is not scrolled so far that its left edge goes under the left-pinned ones", () => {
    assert.equal(hiddenUnderPinnedEnd(1200, 900, 1000), 300, "no room limit given: the whole overhang");
    assert.equal(hiddenUnderPinnedEnd(1200, 900, 40), 40, "only as far as its left edge is clear of the start-pinned columns");
    assert.equal(hiddenUnderPinnedEnd(1200, 900, 0), 0);
  });

  test("a host-owned (fixed) column is never part of the layout the grid reports: it is dropped, the rest keep their order and flags", () => {
    const layout = [{ id: "a", width: 120 }, { id: "__action", pinned: true }, { id: "b", hidden: true }];
    assert.deepEqual(withoutFixed(layout, [{ id: "a", header: "a" }, { id: "__action", header: "Action", fixed: true }, { id: "b", header: "b" }]), [{ id: "a", width: 120 }, { id: "b", hidden: true }]);
    const same = [{ id: "a" }];
    assert.equal(withoutFixed(same, [{ id: "a", header: "a" }]), same, "no fixed column: the same array, nothing copied");
  });

  test("a host-owned column that is resizable still never reaches the reported layout, whatever width it has", () => {
    const layout = [{ id: "a" }, { id: "__action", width: 300 }];
    const cols = [{ id: "a", header: "a" }, { id: "__action", header: "Action", fixed: true, resizable: true }];
    assert.deepEqual(withoutFixed(layout, cols), [{ id: "a" }]);
  });

  test("resize handles: the right edge for a plain column, none for a host-owned column that is not resizable, the left edge for one pinned at the end", () => {
    const order = ["a", "b", "__action"];
    assert.deepEqual([...resizeHandles(order, [], new Set(), new Set(["__action"]))], [["a", "right"], ["b", "right"], ["__action", "none"]], "fixed and not resizable: none");
    const scrolling = resizeHandles(order, [], new Set(["__action"]), new Set(["__action"]));
    assert.equal(scrolling.get("__action"), "right", "last column, not pinned: its right edge like any column");
    assert.equal(scrolling.get("b"), "right");
  });

  test("resize handles: pinned at the end, the Action handle is on its left edge and the column before it gives up its right handle at that spot", () => {
    const h = resizeHandles(["a", "b", "__action"], ["__action"], new Set(["__action"]), new Set(["__action"]));
    assert.equal(h.get("__action"), "left");
    assert.equal(h.get("b"), "none", "the neighbour's handle is at the same spot: the Action one wins");
    assert.equal(h.get("a"), "right");
  });

  test("stacking: a pinned header is above every unpinned column's resize handle (so no handle can be pressed through it, or sit on a pinned column's own handle), and a pinned column's own handle stays above its header's content", () => {
    assert.ok(handleZIndex(false) < PINNED_HEADER_Z, "an unpinned handle is under a pinned header");
    assert.ok(handleZIndex(false) >= 1, "but above the neighbouring headers it overlaps by 3 px");
    assert.ok(handleZIndex(true) > handleZIndex(false), "inside its own pinned header the handle is above the header's content");
  });
  test("a resize handle sits astride its edge, but inside the header on the last column's right edge (it must not widen the grid)", () => {
    assert.equal(handlePlacement("right", false), "right");
    assert.equal(handlePlacement("left", false), "left");
    assert.equal(handlePlacement("left", true), "left", "an end-pinned last column resizes from its left edge, which is inside the grid");
    assert.equal(handlePlacement("right", true), "right-inside");
  });
});
