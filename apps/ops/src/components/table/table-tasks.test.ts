import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TaskDTO } from "@wb/types";
import { waitingByRow } from "@wb/core/table-grid/waiting";
import { lookupItems, readTableTasks, tableReadNeeded } from "./table-tasks.ts";

// #993: the grid's waiting lookup comes from the table's own tasks, all pages, not the first 200 tasks of the workspace
const task = (n: number, tableId = "t1"): TaskDTO =>
  ({ run: { tableId, rowId: `r${n}`, statusColumnId: "s1" }, row: { id: `r${n}` }, transitions: [{ key: "reopen", label: "Reopen to change" }] }) as unknown as TaskDTO;

/** A fake my-tasks route: 450 tasks of the table, newest first, `limit` per page, a cursor that is the offset. */
function route(total: number) {
  const calls: Array<Record<string, string>> = [];
  const all = Array.from({ length: total }, (_, i) => task(i));
  const get = async (_path: string, query: Record<string, string>) => {
    calls.push(query);
    const from = query.before ? Number(query.before) : 0;
    const limit = Number(query.limit);
    const items = all.slice(from, from + limit);
    return { items, nextCursor: from + limit < total ? String(from + limit) : null };
  };
  return { get, calls };
}

describe("[ops-ui] the grid's waiting lookup reads the table's tasks, all pages", () => {
  test("a row whose task is past the first 200 is found, like one inside them", async () => {
    const { get } = route(450);
    const { items } = await readTableTasks(get, "w1", "t1");
    const byRow = waitingByRow(items, "t1");
    assert.equal(byRow.size, 450);
    assert.ok(byRow.get("r449:s1"), "the oldest task is in the lookup");
    assert.deepEqual(byRow.get("r449:s1")!.transitions, byRow.get("r0:s1")!.transitions);
  });

  test("it asks the route for this table, 200 a page, one request per page and none per row", async () => {
    const { get, calls } = route(450);
    await readTableTasks(get, "w1", "t1");
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.table === "t1" && c.limit === "200"));
  });

  test("a table with fewer than 200 tasks is one request", async () => {
    const { get, calls } = route(30);
    const out = await readTableTasks(get, "w1", "t1");
    assert.equal(calls.length, 1);
    assert.equal(out.items.length, 30);
    assert.equal(out.truncated, false);
  });

  test("a workspace with no engine yet has no tasks", async () => {
    const get = async () => {
      throw Object.assign(new Error("not found"), { status: 404 });
    };
    assert.deepEqual(await readTableTasks(get as never, "w1", "t1", (e) => (e as { status?: number }).status === 404), { items: [], truncated: false });
  });
});

describe("[ops-ui] the 1000-row cap of the table read", () => {
  test("the read stops once 1000 rows wait and says it was cut", async () => {
    const { get, calls } = route(2500);
    const out = await readTableTasks(get, "w1", "t1");
    assert.equal(calls.length, 5);
    assert.equal(out.items.length, 1000);
    assert.equal(out.truncated, true);
  });
});

describe("[ops-ui] where the grid's waiting lookup reads from", () => {
  const shell = [task(1), task(2)];
  const table = [task(1), task(2), task(3)];

  test("a table read is made when the Waiting on me filter is on, or the shell page has more pages", () => {
    assert.equal(tableReadNeeded({ previewing: false, waitingFilterOn: false, shellHasMore: true }), true);
    assert.equal(tableReadNeeded({ previewing: false, waitingFilterOn: true, shellHasMore: false }), true);
  });

  test("no table read when the shell page already holds every task, or while the shell page is not loaded, or in a preview", () => {
    assert.equal(tableReadNeeded({ previewing: false, waitingFilterOn: false, shellHasMore: false }), false);
    assert.equal(tableReadNeeded({ previewing: false, waitingFilterOn: false, shellHasMore: undefined }), false);
    assert.equal(tableReadNeeded({ previewing: true, waitingFilterOn: true, shellHasMore: true }), false);
  });

  test("the lookup is the table's tasks once that read has landed, else the shell's first page", () => {
    assert.deepEqual(lookupItems({ tableRead: true, tableItems: table, shellItems: shell }), table);
    assert.deepEqual(lookupItems({ tableRead: true, tableItems: undefined, shellItems: shell }), shell);
    assert.deepEqual(lookupItems({ tableRead: false, tableItems: table, shellItems: shell }), shell);
    assert.deepEqual(lookupItems({ tableRead: false, tableItems: undefined, shellItems: undefined }), []);
  });
});
