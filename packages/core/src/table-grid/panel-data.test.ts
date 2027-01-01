import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPanelData, readCompare, readLinked, readView, type PanelGet } from "./panel-data.ts";

const col = (key: string, extra: Record<string, unknown> = {}) => ({ id: `id-${key}`, key, label: key.toUpperCase(), isSystem: false, hidden: false, linkTableId: null, ...extra });

/** A fake platform: path (without query) → answer; records every call. */
function fake(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const get = (async (path: string, query?: Record<string, string>) => {
    const k = query ? `${path}?${new URLSearchParams(query)}` : path;
    calls.push(k);
    if (!(k in routes) && !(path in routes)) throw new Error(`no route ${k}`);
    const v = k in routes ? routes[k] : routes[path];
    if (v instanceof Error) throw v;
    return v;
  }) as PanelGet;
  return { get, calls };
}
const T = { tableId: "t1", rowId: "r1" };

describe("[platform] panel data (form host)", () => {
  test("readLinked reads the linked row and returns only the chosen visible columns", async () => {
    const { get, calls } = fake({
      "/v1/tables/t1/rows/r1": { row: { values: {} }, columns: [col("asset", { linkTableId: "t2" })], linksOut: [{ columnKey: "asset", row: { id: "a1", title: "AC-1" } }] },
      "/v1/tables/t2/rows/a1": { row: { values: { serial: "AC-1", kind: "hvac", site: { id: "s1", title: "North Depot" } } }, columns: [], linksOut: [] },
    });
    assert.deepEqual(await readLinked({ get, ...T }, "asset", ["site", "serial", "secret"]), { site: "North Depot", serial: "AC-1" });
    assert.deepEqual(calls, ["/v1/tables/t1/rows/r1", "/v1/tables/t2/rows/a1"]);
  });

  test("readLinked is null when nothing is linked", async () => {
    const { get } = fake({ "/v1/tables/t1/rows/r1": { row: { values: {} }, columns: [col("asset", { linkTableId: "t2" })], linksOut: [] } });
    assert.equal(await readLinked({ get, ...T }, "asset"), null);
  });

  test("readView turns a link view into columns and rows (the view's columns, in order)", async () => {
    const { get } = fake({
      "/v1/tables/t1/rows/r1/related-views/past": {
        view: { kind: "link", columns: ["id-b", "id-a"] },
        groups: [{ latest: { type: "row", tableId: "t3", row: { values: { a: "x", b: 2 } } } }, { latest: null }],
      },
      "/v1/tables/t3": { columns: [col("a"), col("b")] },
    });
    assert.deepEqual(await readView({ get, ...T }, "past"), { columns: [{ key: "b", label: "B" }, { key: "a", label: "A" }], rows: [{ b: 2, a: "x" }] });
  });

  test("readView of a step view lists the moves, read with history=all", async () => {
    const { get, calls } = fake({
      "/v1/tables/t1/rows/r1/related-views/path": { view: { kind: "step", columns: [] }, groups: [] },
      "/v1/tables/t1/rows/r1/related-views/path?history=all": {
        view: { kind: "step", columns: [] },
        groups: [{ history: [{ type: "step", toState: { key: "submitted", name: "Submitted" }, at: "2026-10-01T10:00:00Z" }, { type: "run" }] }],
      },
    });
    const v = await readView({ get, ...T }, "path");
    assert.deepEqual(v.rows, [{ state: "Submitted", at: "2026-10-01T10:00:00Z" }]);
    assert.equal(calls.length, 2);
  });

  const checklist = { shots: { front: { photos: [] } } };
  const rowRead = { row: { values: { checklist } }, columns: [col("status")], linksOut: [] };
  const related = (to: string) => ({ groups: [{ history: [{ type: "step", toState: { key: to } }] }] });

  test("readCompare gives the row's checklist once one of the steps has been entered", async () => {
    const { get, calls } = fake({
      "/v1/tables/t1/rows/r1": rowRead,
      "/v1/tables/t1/rows/r1/related?kind=step&key=id-status&history=all&limit=100": related("submitted"),
    });
    assert.deepEqual(await readCompare({ get, ...T }, "status", ["submitted"], "checklist"), checklist);
    assert.equal(calls.length, 2);
  });

  test("compare shows nothing when no named step was entered, the value is hidden, or a read fails", async () => {
    const base = { "/v1/tables/t1/rows/r1": rowRead };
    const none = fake({ ...base, "/v1/tables/t1/rows/r1/related?kind=step&key=id-status&history=all&limit=100": related("draft") });
    assert.equal(await readCompare({ get: none.get, ...T }, "status", ["submitted"], "checklist"), null);
    const hidden = fake({ "/v1/tables/t1/rows/r1": { ...rowRead, row: { values: {} } }, "/v1/tables/t1/rows/r1/related?kind=step&key=id-status&history=all&limit=100": related("submitted") });
    assert.equal(await readCompare({ get: hidden.get, ...T }, "status", ["submitted"], "checklist"), null);
    const noStatus = fake({ "/v1/tables/t1/rows/r1": { ...rowRead, columns: [] } });
    assert.equal(await readCompare({ get: noStatus.get, ...T }, "status", ["submitted"], "checklist"), null);
  });

  test("createPanelData offers all three reads", () => {
    const p = createPanelData({ get: fake({}).get, ...T });
    assert.deepEqual(Object.keys(p).sort(), ["readCompare", "readLinked", "readView"]);
  });
});
