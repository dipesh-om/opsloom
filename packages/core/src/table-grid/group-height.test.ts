import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { barRoom, groupBoxHeight, groupScrolls } from "./group-height.ts";

describe("[ops-ui] group box height", () => {
  test("a short group is as tall as its rows plus the border (32 px rows)", () => {
    assert.equal(groupBoxHeight({ loaded: 3, hasNextPage: false, rowHeight: 32, max: 384 }), 3 * 32 + 2);
  });

  test("on a touch screen the rows are 44 px and the box grows with them (5 rows: 222, not the 162 the 32 px rows gave)", () => {
    assert.equal(groupBoxHeight({ loaded: 5, hasNextPage: false, rowHeight: 44, max: 384 }), 5 * 44 + 2);
  });

  test("an empty group still shows one row", () => {
    assert.equal(groupBoxHeight({ loaded: 0, hasNextPage: false, rowHeight: 44, max: 384 }), 44 + 2);
  });

  test("a tall group stops at the maximum and scrolls", () => {
    assert.equal(groupBoxHeight({ loaded: 100, hasNextPage: false, rowHeight: 44, max: 384 }), 384);
  });

  test("a group with a next page is always the maximum, so the next page can load by scrolling", () => {
    assert.equal(groupBoxHeight({ loaded: 2, hasNextPage: true, rowHeight: 32, max: 384 }), 384);
  });

  test("the box always adds the classic scrollbar's size for the sideways bar, so no row is hidden (1 row: 34 + 15; capped: 384 + 15; none on overlay)", () => {
    assert.equal(groupBoxHeight({ loaded: 1, hasNextPage: false, rowHeight: 32, max: 384, bar: 15 }), 32 + 2 + 15);
    assert.equal(groupBoxHeight({ loaded: 100, hasNextPage: false, rowHeight: 32, max: 384, bar: 15 }), 384 + 15);
    assert.equal(groupBoxHeight({ loaded: 2, hasNextPage: true, rowHeight: 32, max: 384, bar: 15 }), 384 + 15);
    assert.equal(groupBoxHeight({ loaded: 3, hasNextPage: false, rowHeight: 32, max: 384, bar: 0 }), 3 * 32 + 2);
  });

  test("exactly 12 rows of 32 (384) are not clipped by the border: the box is 386, and 13 rows are capped at 384", () => {
    assert.equal(groupBoxHeight({ loaded: 12, hasNextPage: false, rowHeight: 32, max: 384 }), 386);
    assert.equal(groupBoxHeight({ loaded: 13, hasNextPage: false, rowHeight: 32, max: 384 }), 384);
  });

  test("a group scrolls up and down with a next page or rows taller than the cap: 12 rows of 32 (384) do not, 13 do, 9 rows of 44 (396) do", () => {
    assert.equal(groupScrolls({ loaded: 12, hasNextPage: false, rowHeight: 32, max: 384 }), false);
    assert.equal(groupScrolls({ loaded: 13, hasNextPage: false, rowHeight: 32, max: 384 }), true);
    assert.equal(groupScrolls({ loaded: 9, hasNextPage: false, rowHeight: 44, max: 384 }), true);
    assert.equal(groupScrolls({ loaded: 1, hasNextPage: true, rowHeight: 32, max: 384 }), true);
    assert.equal(groupScrolls({ loaded: 0, hasNextPage: false, rowHeight: 32, max: 384 }), false);
  });

  test("a grid leaves the bar's width free unless it has its own up-and-down bar; the strip always does; nothing on overlay bars", () => {
    assert.equal(barRoom(15), 15); // the strip, or a short group
    assert.equal(barRoom(15, false), 15);
    assert.equal(barRoom(15, true), 0);
    assert.equal(barRoom(0, false), 0);
  });

  test("the group view sizes its box with the grid's real row height, not a constant of its own", () => {
    const src = fs.readFileSync(new URL("./group-view.tsx", import.meta.url), "utf8");
    assert.match(src, /useRowHeight\(ROW_HEIGHT\)/); // the 44 px on touch comes from the grid's own hook
    assert.match(src, /groupBoxHeight\(\{[^}]*rowHeight[^}]*\}\)/);
    assert.doesNotMatch(src, /\* ROW_HEIGHT \+ 2/); // the old 32 px arithmetic is gone
    assert.match(src, /\}, \[probeShown\]\)/); // the probe sits after the early returns: the read must wait for it, or the bar stays 0 on a fresh load
    assert.match(src, /groupScrolls\(/); // the up-and-down overflow comes from the pure decision, not from a measurement
    assert.doesNotMatch(src, /ResizeObserver|querySelector/); // no grid reads its own layout (only the one probe is measured, once)
  });
});
