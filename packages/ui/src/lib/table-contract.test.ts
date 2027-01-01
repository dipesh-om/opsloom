import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clampColumnWidth, COLUMN_MAX_WIDTH, COLUMN_MIN_WIDTH, COLUMN_WIDTH_BY_TYPE, isTruncated, truncatedTextAffordances } from "./table-contract.ts";

describe("[builder-ui] table width contract", () => {
  test("column widths stay within 72..480", () => {
    assert.equal(clampColumnWidth(10), COLUMN_MIN_WIDTH);
    assert.equal(clampColumnWidth(1200), COLUMN_MAX_WIDTH);
    assert.equal(clampColumnWidth(200.4), 200);
  });

  test("a column minWidth can raise the floor but not go below 72", () => {
    assert.equal(clampColumnWidth(50, 120), 120);
    assert.equal(clampColumnWidth(50, 40), COLUMN_MIN_WIDTH);
  });

  test("every default width is inside the bounds", () => {
    for (const w of Object.values(COLUMN_WIDTH_BY_TYPE)) assert.ok(w >= 72 && w <= 480);
  });

  test("isTruncated compares scroll and client width", () => {
    assert.equal(isTruncated({ scrollWidth: 300, clientWidth: 200 }), true);
    assert.equal(isTruncated({ scrollWidth: 200, clientWidth: 200 }), false);
  });
  test("a declared minWidth above the cap wins over it", () => {
    assert.equal(clampColumnWidth(300, 600), 600);
    assert.equal(clampColumnWidth(900, 600), 600);
  });
  test("a non-finite width or minWidth falls back to the floor", () => {
    assert.equal(clampColumnWidth(Number.NaN), 72);
    assert.equal(clampColumnWidth(Number.POSITIVE_INFINITY), 72);
    assert.equal(clampColumnWidth(200, Number.NaN), 200);
  });
  test("saved widths above the 480 cap are shrunk to it", () => assert.equal(clampColumnWidth(1200), 480));
  test("truncated text is a tab stop and shows a tooltip only while cut off", () => {
    assert.deepEqual(truncatedTextAffordances(false, true, "abc"), { tabbable: false, tooltip: false });
    assert.deepEqual(truncatedTextAffordances(true, true, "abc"), { tabbable: true, tooltip: true });
  });
  test("truncated text inside another focus target is never a tab stop, and no text means no tooltip", () => {
    assert.deepEqual(truncatedTextAffordances(true, false, "abc"), { tabbable: false, tooltip: true });
    assert.deepEqual(truncatedTextAffordances(true, true, undefined), { tabbable: true, tooltip: false });
  });
});
