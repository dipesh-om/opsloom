import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnLayout } from "@wb/types";
import { fromGridLayout, toGridLayout } from "./layout.ts";
import { amount, col, cols, due, notes, stage } from "./fixtures.test-helpers.ts";

// Every live column (cols minus the deleted `old`), in a non-default order.
const L: ColumnLayout[] = [
  { key: "amount", position: 0, width: 120, frozen: true },
  { key: "stage", position: 1, frozen: true },
  { key: "due", position: 2, hidden: true },
  { key: "notes", position: 3, width: 300 },
  { key: "vendor", position: 4 },
  { key: "paid", position: 5, frozen: false },
  { key: "tags", position: 6, hidden: false },
  { key: "title", position: 7 },
];

describe("[ops-ui] layout", () => {
  test("frozen ↔ pinned, widths and order survive a round trip", () => assert.deepEqual(fromGridLayout(toGridLayout(L, cols), cols), L));

  test("grid ids are column keys, frozen maps to pinned, array order follows position", () => {
    const shuffled = [L[2], L[0], L[1]];
    assert.deepEqual(toGridLayout(shuffled, [stage, due, amount]), [
      { id: "amount", width: 120, pinned: true },
      { id: "stage", pinned: true },
      { id: "due", hidden: true },
    ]);
  });

  test("columns missing from the saved layout are appended by ColumnDTO.position with their table defaults", () => {
    const wide = col("wide", "text", "Wide", 10, { width: 240, hidden: true });
    assert.deepEqual(toGridLayout([{ key: "notes", position: 0 }], [wide, amount, notes, stage]), [
      { id: "notes" },
      { id: "stage" },
      { id: "amount" },
      { id: "wide", width: 240, hidden: true },
    ]);
  });

  test("layout entries for unknown or deleted columns are dropped", () => {
    assert.deepEqual(toGridLayout([{ key: "gone", position: 0 }, { key: "old", position: 1 }, { key: "stage", position: 2 }], [stage]), [{ id: "stage" }]);
    assert.deepEqual(fromGridLayout([{ id: "gone" }, { id: "stage", pinned: true }], [stage]), [{ key: "stage", position: 0, frozen: true }]);
  });

  test("fromGridLayout numbers positions by array order", () =>
    assert.deepEqual(fromGridLayout([{ id: "due" }, { id: "stage", width: 90 }], cols), [
      { key: "due", position: 0 },
      { key: "stage", position: 1, width: 90 },
    ]));
});
