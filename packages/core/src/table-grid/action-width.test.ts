import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { COLUMN_MAX_WIDTH } from "@wb/ui/lib/table-contract";
import {
  ACTION_CELL_BORDER,
  ACTION_CELL_PADDING,
  ACTION_COLUMN_ID,
  ACTION_COLUMN_MIN_WIDTH,
  ACTION_COLUMN_WIDTH,
  ACTION_MORE_WIDTH,
  ACTION_MORE_WIDTH_TOUCH,
  actionColumnPlacement,
  clampActionWidth,
} from "./action-column.ts";
import { actionWidthKey, readActionWidth, writeActionWidth, type Store } from "./action-width.ts";
import { fromGridLayout, toGridLayout } from "./layout.ts";
import { CONTROL_GAP, MIN_NAMED_WIDTH, actionLayout } from "./waiting.ts";

const memory = (): Store & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
};

describe("[ops-ui] the Action column's width and place", () => {
  test("it starts at 180 px", () => {
    assert.equal(ACTION_COLUMN_WIDTH, 180);
  });

  test("pinned at the right only while Waiting on me is on; without it the last column; no column without a workflow or on a read-only table", () => {
    const base = { waiting: true, readOnly: false, boundWorkflows: 1 };
    assert.equal(actionColumnPlacement({ ...base, waitingFilterOn: true }), "pinned");
    assert.equal(actionColumnPlacement({ ...base, waitingFilterOn: false }), "scrolling");
    assert.equal(actionColumnPlacement({ ...base, boundWorkflows: 0, waitingFilterOn: true }), "none");
    assert.equal(actionColumnPlacement({ ...base, readOnly: true, waitingFilterOn: true }), "none");
    assert.equal(actionColumnPlacement({ ...base, waiting: false, waitingFilterOn: true }), "none", "a view-as preview or the builder has no waiting context");
  });

  test("the width is clamped to the minimum and to the grid's usual maximum", () => {
    assert.equal(clampActionWidth(10), ACTION_COLUMN_MIN_WIDTH);
    assert.equal(clampActionWidth(ACTION_COLUMN_MIN_WIDTH), ACTION_COLUMN_MIN_WIDTH);
    assert.equal(clampActionWidth(200.4), 200);
    assert.equal(clampActionWidth(99999), COLUMN_MAX_WIDTH);
    assert.equal(clampActionWidth(Number.NaN), ACTION_COLUMN_MIN_WIDTH);
  });

  test("the minimum leaves the named button at least MIN_NAMED_WIDTH beside More actions, with a mouse (28 px) and with a coarse pointer (44 px), so a resize can never reach the lone menu", () => {
    for (const more of [ACTION_MORE_WIDTH, ACTION_MORE_WIDTH_TOUCH]) {
      const room = ACTION_COLUMN_MIN_WIDTH - ACTION_CELL_BORDER - ACTION_CELL_PADDING - more - CONTROL_GAP;
      assert.ok(room >= MIN_NAMED_WIDTH, `more ${more}: room ${room}`);
      for (const name of [40, 140, 400]) {
        const k = actionLayout({ cellWidth: ACTION_COLUMN_MIN_WIDTH - ACTION_CELL_BORDER - ACTION_CELL_PADDING, nameWidth: name, moreWidth: more });
        assert.notEqual(k, "menu", `more ${more}, name ${name}`);
      }
    }
    assert.equal(ACTION_COLUMN_MIN_WIDTH, 129);
    assert.ok(ACTION_COLUMN_WIDTH >= ACTION_COLUMN_MIN_WIDTH);
  });

  test("the width is kept per table, in the person's browser, and read back clamped", () => {
    const s = memory();
    assert.equal(readActionWidth(s, "t1"), undefined, "nothing kept: the default stands");
    assert.equal(writeActionWidth(s, "t1", 260), true);
    assert.equal(readActionWidth(s, "t1"), 260);
    assert.equal(readActionWidth(s, "t2"), undefined, "another table keeps its own");
    writeActionWidth(s, "t1", 5);
    assert.equal(readActionWidth(s, "t1"), ACTION_COLUMN_MIN_WIDTH);
  });

  test("storage that is missing, blocked or holds junk behaves as nothing kept", () => {
    assert.equal(readActionWidth(null, "t1"), undefined);
    assert.equal(writeActionWidth(null, "t1", 200), false);
    const s = memory();
    for (const junk of ["", "abc", "{}", "-3", "NaN", "null"]) {
      s.map.set(actionWidthKey("t1"), junk);
      assert.equal(readActionWidth(s, "t1"), undefined, junk);
    }
    const blocked: Store = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); } };
    assert.equal(readActionWidth(blocked, "t1"), undefined);
    assert.equal(writeActionWidth(blocked, "t1", 200), false);
  });

  test("the stored width never enters what is saved: not the layout of a view, not the person's layout", () => {
    const cols = [{ id: "c1", key: "name", position: 0, width: null, deletedAt: null }] as never;
    const dragged = [{ id: "name", width: 150 }, { id: ACTION_COLUMN_ID, width: 300, pinned: true }];
    const saved = fromGridLayout(dragged, cols);
    assert.deepEqual(saved, [{ key: "name", position: 0, width: 150 }]);
    assert.deepEqual(toGridLayout([{ key: ACTION_COLUMN_ID, position: 0, width: 300 }], cols), [{ id: "name" }]);
    assert.ok(!actionWidthKey("t1").includes("view"), "its own key, apart from any saved state");
  });
});
