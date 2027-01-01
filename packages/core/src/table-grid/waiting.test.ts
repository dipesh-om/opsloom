import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AvailableTransitionDTO, TaskDTO } from "@wb/types";
import { actionLayout, MIN_NAMED_WIDTH, rowIdsParam, rowSubsetLabel, splitTransitions, waitingKey, waitingRowIds, waitingByRow } from "./waiting.ts";

const tr = (key: string, name = key): AvailableTransitionDTO => ({ key, name, toState: key, formVersionId: null, bulkCapable: false, optional: false, hasChecks: false, hasPreCalls: false });
const task = (rowId: string | null, statusColumnId: string | null, transitions: AvailableTransitionDTO[], tableId: string | null = "t1"): TaskDTO =>
  ({ run: { id: `run-${rowId}`, tableId, rowId, statusColumnId }, row: rowId ? { id: rowId, title: rowId } : null, transitions }) as unknown as TaskDTO;

describe("[ops-ui] waiting on me", () => {
  test("waitingByRow keys a task by row and status column, for one table only", () => {
    const items = [task("r1", "c1", [tr("approve")]), task("r2", "c1", [tr("a")], "other"), task(null, null, [tr("x")], null)];
    const map = waitingByRow(items, "t1");
    assert.deepEqual([...map.keys()], [waitingKey("r1", "c1")]);
    assert.equal(map.get(waitingKey("r1", "c1"))?.transitions[0]?.key, "approve");
  });

  test("a task with no transition is not waiting", () => {
    assert.equal(waitingByRow([task("r1", "c1", [])], "t1").size, 0);
  });

  test("waitingRowIds lists each row once, in task order", () => {
    assert.deepEqual(waitingRowIds([task("r1", "c1", [tr("a")]), task("r1", "c2", [tr("a")]), task("r2", "c1", [tr("a")])], "t1"), ["r1", "r2"]);
  });

  test("splitTransitions: the first the server lists is the main one, the rest go in More", () => {
    assert.deepEqual(splitTransitions([tr("approve"), tr("back"), tr("reject")]).more.map((t) => t.key), ["back", "reject"]);
    assert.equal(splitTransitions([tr("approve"), tr("back")]).main?.key, "approve");
    assert.deepEqual(splitTransitions([tr("only")]).more, []);
    assert.equal(splitTransitions([]).main, null);
  });

  test("rowSubsetLabel reads 'n of m rows' with the real numbers", () => {
    assert.equal(rowSubsetLabel(2, 4), "2 of 4 rows");
    assert.equal(rowSubsetLabel(1, 1204), "1 of 1,204 rows");
    assert.equal(rowSubsetLabel(0, 4), "0 of 4 rows");
    assert.equal(rowSubsetLabel(undefined, 4), null);
    assert.equal(rowSubsetLabel(2, undefined), "2 rows");
  });

  test("rowIdsParam: a comma list, the empty string for an empty list, undefined when there is no subset", () => {
    assert.equal(rowIdsParam(["a", "b"]), "a,b");
    assert.equal(rowIdsParam([]), "");
    assert.equal(rowIdsParam(undefined), undefined);
  });

  test("actionLayout: the full name and More when they fit, the name cut when it is too long, one menu only when less than the minimum is left for the button", () => {
    assert.equal(MIN_NAMED_WIDTH, 64);
    // "Approve mandate" is 130 px, More 28 px, the gap 4 px: 162 px
    assert.equal(actionLayout({ cellWidth: 162, nameWidth: 130, moreWidth: 28 }), "full");
    assert.equal(actionLayout({ cellWidth: 230, nameWidth: 130, moreWidth: 28 }), "full");
    assert.equal(actionLayout({ cellWidth: 161, nameWidth: 130, moreWidth: 28 }), "cut", "one px short: the name is cut, not dropped");
    // the default 240 px cell and a 33-letter name (about 235 px as a button): cut, More stays
    assert.equal(actionLayout({ cellWidth: 240, nameWidth: 235, moreWidth: 28 }), "cut");
    assert.equal(actionLayout({ cellWidth: 150, nameWidth: 130, moreWidth: 28 }), "cut", "150 px: 118 px are left for the button");
    // the widths that gave the single menu before: 72 and 90 px leave under the minimum; 96 px leaves exactly 64
    for (const w of [72, 90, 95]) assert.equal(actionLayout({ cellWidth: w, nameWidth: 130, moreWidth: 28 }), "menu", `${w}px leaves under ${MIN_NAMED_WIDTH}px for the button`);
    assert.equal(actionLayout({ cellWidth: 96, nameWidth: 130, moreWidth: 28 }), "cut");
    // no More: the button gets the whole cell, no gap
    assert.equal(actionLayout({ cellWidth: 130, nameWidth: 130, moreWidth: 0 }), "full", "a lone button needs no gap");
    assert.equal(actionLayout({ cellWidth: 100, nameWidth: 130, moreWidth: 0 }), "cut");
    assert.equal(actionLayout({ cellWidth: 63, nameWidth: 130, moreWidth: 0 }), "menu");
    // a name shorter than the minimum is never cut and never a menu when it fits
    assert.equal(actionLayout({ cellWidth: 60, nameWidth: 50, moreWidth: 0 }), "full");
    assert.equal(actionLayout({ cellWidth: 60, nameWidth: 60, moreWidth: 0 }), "full", "a name that fits exactly is whole, even in under the minimum");
    assert.equal(actionLayout({ cellWidth: 60, nameWidth: 61, moreWidth: 0 }), "menu", "one px too long in under the minimum: one menu");
  });
});
