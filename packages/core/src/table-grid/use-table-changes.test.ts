import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import type { InfiniteData } from "@tanstack/react-query";
import type { ListRowsResult, RowDTO } from "@wb/types";
import { createIdBatcher, heldBack, mergeRefetchedPages, mergeRefetchedRows, rowIdOf } from "./changes.ts";

const ID = "r1";
const r = (values: Record<string, unknown>, version = 1, id = ID) => ({ id, version, values }) as unknown as RowDTO;

describe("[ops-ui] merging refetched rows", () => {
  test("keeps local values of pending cells and takes everything else", () =>
    assert.deepEqual(
      mergeRefetchedRows([r({ name: "mine", amount: 1 })], [r({ name: "theirs", amount: 2 })], new Map([[ID, new Set(["name"])]]))[0].values,
      { name: "mine", amount: 2 },
    ));
  test("without pending cells the fresh row is taken as is", () => {
    const fresh = r({ name: "theirs" }, 2);
    assert.equal(mergeRefetchedRows([r({ name: "mine" })], [fresh], new Map())[0], fresh);
  });
  test("a cached row with a higher version is kept whole", () => {
    const mine = r({ name: "saved" }, 5);
    assert.equal(mergeRefetchedRows([mine], [r({ name: "old" }, 4)], new Map())[0], mine);
  });
  test("membership and order follow the fresh rows", () => {
    const out = mergeRefetchedRows([r({}, 1, "a"), r({}, 1, "b")], [r({}, 1, "c"), r({}, 1, "a")], new Map());
    assert.deepEqual(out.map((x) => x.id), ["c", "a"]);
  });
  test("a pending key the cached row never had is dropped from the fresh row", () => {
    const out = mergeRefetchedRows([r({})], [r({ name: "theirs" })], new Map([[ID, new Set(["name"])]]));
    assert.deepEqual(out[0].values, {});
  });
  test("pages keep the fresh layout and total", () => {
    const page = (rows: RowDTO[], nextCursor: string | null): ListRowsResult => ({ rows, nextCursor, total: 3 }) as ListRowsResult;
    const cached = { pages: [page([r({ v: "a" }, 1, "a")], "c1"), page([r({ v: "b" }, 1, "b")], null)], pageParams: [null, "c1"] } as InfiniteData<ListRowsResult>;
    const fresh = { pages: [page([r({ v: "a2" }, 2, "a")], "c1"), page([r({ v: "b2" }, 2, "b"), r({ v: "c" }, 1, "c")], null)], pageParams: [null, "c1"] } as InfiniteData<ListRowsResult>;
    const out = mergeRefetchedPages(cached, fresh, new Map([["b", new Set(["v"])]]));
    assert.deepEqual(out.pages.map((p) => p.rows.map((x) => x.values.v)), [["a2"], ["b", "c"]]);
    assert.equal(out.pages[0].total, 3);
  });
  test("heldBack lists the rows with a pending cell", () =>
    assert.deepEqual(heldBack(["a", "b"], new Map([["b", new Set(["x"])], ["a", new Set<string>()]])), ["b"]));
});

describe("[ops-ui] change batching", () => {
  test("ids arriving within the window are flushed once, without duplicates", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const got: string[][] = [];
      const b = createIdBatcher((ids) => got.push(ids), 300);
      b.add("a");
      mock.timers.tick(200);
      b.add("b");
      b.add("a");
      mock.timers.tick(299);
      assert.deepEqual(got, []);
      mock.timers.tick(1);
      assert.deepEqual(got, [["a", "b"]]);
    } finally {
      mock.timers.reset();
    }
  });
  test("cancel drops what is gathered", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const got: string[][] = [];
      const b = createIdBatcher((ids) => got.push(ids), 300);
      b.add("a");
      b.cancel();
      mock.timers.tick(1000);
      assert.deepEqual(got, []);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("[ops-ui] row_changed payload", () => {
  test("reads the row id and lsn of this table only", () => {
    assert.deepEqual(rowIdOf({ table_id: "t", row_id: "r", op: "updated", lsn: "0/5" }, "t"), { rowId: "r", lsn: "0/5" });
    assert.equal(rowIdOf({ table_id: "other", row_id: "r" }, "t"), null);
    assert.equal(rowIdOf(null, "t"), null);
    assert.deepEqual(rowIdOf({ table_id: "t", row_id: "r", lsn: null }, "t"), { rowId: "r", lsn: null });
  });
});

describe("[ops-ui] change batching max wait", () => {
  test("steady activity still flushes within the max wait", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const got: string[][] = [];
      const b = createIdBatcher((ids) => got.push(ids), 300, 1000);
      for (let t = 0; t < 1000; t += 200) {
        b.add(`r${t}`);
        mock.timers.tick(200);
      }
      assert.equal(got.length, 1);
    } finally {
      mock.timers.reset();
    }
  });
});
