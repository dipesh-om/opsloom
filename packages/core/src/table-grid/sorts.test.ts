import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SortSpec } from "@wb/types";
import { ROW_NO_HINT, SORT_LIMIT_HINT, showSpeedUpHint, addSort, applyGridSorting, moveSort, removeSortAt, setSortDir, sortsToGrid } from "./sorts.ts";

const a: SortSpec = { column: "stage", dir: "asc" };
const b: SortSpec = { column: "amount", dir: "desc" };
const c: SortSpec = { column: "due", dir: "asc" };

describe("[ops-ui] sort list edits", () => {
  test("a plain click replaces, a shift-click adds a key", () => {
    assert.deepEqual(applyGridSorting([a, b], [{ id: "due", desc: false }]), { sorts: [c], hint: false });
    assert.deepEqual(applyGridSorting([a], [...sortsToGrid([a]), { id: "amount", desc: false }]), { sorts: [a, { column: "amount", dir: "asc" }], hint: false });
  });

  test("a 4th shift-click is ignored with a hint", () => {
    const four = [...sortsToGrid([a, b, c]), { id: "notes", desc: false }];
    assert.deepEqual(applyGridSorting([a, b, c], four), { sorts: [a, b, c], hint: true, message: SORT_LIMIT_HINT });
    assert.deepEqual(addSort([a, b, c], "notes"), { sorts: [a, b, c], hint: true, message: SORT_LIMIT_HINT });
  });

  test("removing a key by cycling it off keeps the rest", () => {
    assert.deepEqual(applyGridSorting([a, b], [{ id: "amount", desc: true }]).sorts, [b]);
  });

  test("reordering keeps the directions", () => {
    assert.deepEqual(moveSort([a, b, c], 2, 0), [c, a, b]);
    assert.deepEqual(moveSort([a, b, c], 0, 1), [b, a, c]);
    assert.deepEqual(moveSort([a, b], 0, 5), [a, b]);
  });

  test("row_no stays last", () => {
    const rn: SortSpec = { column: "row_no", dir: "desc" };
    assert.deepEqual(moveSort([a, rn], 1, 0), [a, rn]);
  });

  test("shift-click on an existing key keeps the priorities", () => {
    const g = (k: SortSpec, desc = k.dir === "desc") => ({ id: k.column, desc });
    // grid reports [B, C, A'] (flipped) or [B, C] (cycled off): the order of A, B, C is unchanged
    assert.deepEqual(applyGridSorting([a, b, c], [g(b), g(c), g(a, true)]).sorts, [{ ...a, dir: "desc" }, b, c]);
    assert.deepEqual(applyGridSorting([a, b, c], [g(b), g(c)]).sorts, [b, c]);
    assert.deepEqual(applyGridSorting([a, b], [g(a), g(b), { id: "due", desc: false }]).sorts, [a, b, c]);
    assert.deepEqual(applyGridSorting([a, b], [{ id: "due", desc: false }]).sorts, [c]);
  });

  test("silent rejections carry a hint", () => {
    const rn: SortSpec = { column: "row_no", dir: "asc" };
    const r = applyGridSorting([rn], [...sortsToGrid([rn]), { id: "due", desc: false }]);
    assert.deepEqual(r, { sorts: [rn], hint: true, message: ROW_NO_HINT });
    assert.deepEqual(addSort([a, rn], "due"), { sorts: [a, rn], hint: true, message: ROW_NO_HINT });
    assert.deepEqual(moveSort([a, rn], 1, 0), [a, rn]);
  });

  test("direction and removal act on one key", () => {
    assert.deepEqual(setSortDir([a, b], 1, "asc"), [a, { column: "amount", dir: "asc" }]);
    assert.deepEqual(removeSortAt([a, b, c], 1), [a, c]);
  });

  test("addSort appends ascending and ignores a column already a key", () => {
    assert.deepEqual(addSort([a], "amount"), { sorts: [a, { column: "amount", dir: "asc" }], hint: false });
    assert.deepEqual(addSort([a], "stage"), { sorts: [a], hint: false });
  });
});

describe("[ops-ui] speed-up hint", () => {
  test("shows only for a flagged shared view with 2+ sort keys; off by default", () => {
    assert.equal(showSpeedUpHint({ scope: "shared", sortKeys: 3 }), false);
    assert.equal(showSpeedUpHint({ canSpeedUp: true, scope: "shared", sortKeys: 2 }), true);
    assert.equal(showSpeedUpHint({ canSpeedUp: true, scope: "shared", sortKeys: 1 }), false);
    assert.equal(showSpeedUpHint({ canSpeedUp: true, scope: "personal", sortKeys: 3 }), false);
    assert.equal(showSpeedUpHint({ canSpeedUp: true, scope: null, sortKeys: 3 }), false);
  });
});
