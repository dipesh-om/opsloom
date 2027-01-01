import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decodeFilters, type TableDTO } from "@wb/types";
import { makeLinkOptions } from "./link-options.ts";

const table = { columns: [{ id: "c1", key: "name" }], titleColumnId: "c1" } as unknown as TableDTO;
const rows = { rows: [{ id: "r1", displayId: "H-1", values: { name: "Pune hub" } }, { id: "r2", displayId: "H-2", values: {} }] };

describe("[forms] form link search with a link_filter (CE-O7 G1)", () => {
  test("sends the resolved filter as row-list filters and maps rows to titles", async () => {
    let seen: { path: string; q: Record<string, string> } | null = null;
    const get = (async (path: string, q: Record<string, string>) => ((seen = { path, q }), rows)) as never;
    const search = makeLinkOptions(get, async () => table);
    const out = await search("t1", " pu ", { and: [{ "==": [{ var: "city" }, "Pune"] }, { "!=": [{ var: "status" }, "closed"] }] });
    assert.deepEqual(out, [{ id: "r1", title: "Pune hub" }, { id: "r2", title: "H-2" }]);
    assert.equal(seen!.path, "/v1/tables/t1/rows");
    assert.equal(seen!.q.search, undefined, "under 3 characters lists the first rows");
    assert.deepEqual(decodeFilters(seen!.q.filters!), [{ column: "city", op: "eq", value: "Pune" }, { column: "status", op: "neq", value: "closed" }]);
  });

  test("no filter sends no filters; a long term is searched", async () => {
    let q: Record<string, string> = {};
    const search = makeLinkOptions((async (_p: string, query: Record<string, string>) => ((q = query), rows)) as never, async () => table);
    await search("t1", "pune");
    assert.equal(q.search, "pune");
    assert.equal(q.filters, undefined);
  });

  test("a filter it can't express is refused, not ignored", async () => {
    const search = makeLinkOptions((async () => rows) as never, async () => table);
    await assert.rejects(() => search("t1", "", { "<": [{ var: "n" }, 3] }), /can't be applied/);
  });
});

// A package can only write a table KEY in a link field's `rules.table` (ids are made at deploy), and the table routes take an id.
describe("[forms] form link search by table key", () => {
  const ID = "6f1c2c3e-5b7a-4a52-9d57-0a1b2c3d4e5f";
  const tables = async () => [{ id: ID, key: "facilities" }, { id: "0d7f4d3a-1c5b-4e2a-8f31-9a8b7c6d5e4f", key: "drawdowns" }];

  test("a table key is looked up in the workspace's tables and searched by its id", async () => {
    const paths: string[] = [];
    const get = (async (path: string) => (paths.push(path), rows)) as never;
    let metaOf = "";
    const search = makeLinkOptions(get, async (id) => ((metaOf = id), table), tables);
    const out = await search("facilities", "pune");
    assert.deepEqual(out, [{ id: "r1", title: "Pune hub" }, { id: "r2", title: "H-2" }]);
    assert.deepEqual(paths, [`/v1/tables/${ID}/rows`]);
    assert.equal(metaOf, ID, "the table meta is read by id too");
  });

  test("a table id is used as it is, with no lookup", async () => {
    let looked = 0;
    const paths: string[] = [];
    const search = makeLinkOptions((async (path: string) => (paths.push(path), rows)) as never, async () => table, async () => (looked++, []));
    await search(ID, "pune");
    assert.equal(looked, 0);
    assert.deepEqual(paths, [`/v1/tables/${ID}/rows`]);
  });

  test("an unknown key is refused with its name, not an empty list", async () => {
    const search = makeLinkOptions((async () => rows) as never, async () => table, tables);
    await assert.rejects(() => search("payment_runs", "pune"), /payment_runs/);
  });
});
