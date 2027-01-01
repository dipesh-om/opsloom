import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ReportColumnDTO } from "@wb/types";
import { chartQuery, shapeSeries } from "./series.ts";

const dim = (key: string, type: ReportColumnDTO["type"] = "text"): ReportColumnDTO => ({ key, label: key, kind: "dimension", type, bucket: null, fn: null, unit: null });
const meas = (key: string): ReportColumnDTO => ({ key, label: key.toUpperCase(), kind: "measure", type: "number", bucket: null, fn: "sum", unit: null });

describe("[reports] series shaping", () => {
  test("x by one measure, no series: one row per x", () => {
    const out = shapeSeries({ columns: [dim("day", "date"), meas("h")], rows: [{ day: "2026-10-01", h: 1 }, { day: "2026-10-02", h: "2.5" }] }, { x: "day", y: ["h"] });
    assert.ok(out);
    assert.equal(out.xKey, "day");
    assert.deepEqual(out.series, ["H"]);
    assert.deepEqual(out.data, [{ day: "2026-10-01", H: 1 }, { day: "2026-10-02", H: 2.5 }]);
  });
  test("a series dimension pivots to one column per value and sums duplicates", () => {
    const out = shapeSeries(
      { columns: [dim("day", "date"), dim("hub"), meas("h")], rows: [{ day: "d1", hub: "A", h: 1 }, { day: "d1", hub: "B", h: 2 }, { day: "d2", hub: "A", h: 3 }, { day: "d2", hub: "A", h: 1 }] },
      { x: "day", series: "hub", y: ["h"] },
    );
    assert.ok(out);
    assert.deepEqual(out.series, ["A", "B"]);
    assert.deepEqual(out.data, [{ day: "d1", A: 1, B: 2 }, { day: "d2", A: 4, B: null }]);
  });
  test("series with several measures are named 'value, measure'", () => {
    const out = shapeSeries(
      { columns: [dim("day"), dim("hub"), meas("h"), meas("n")], rows: [{ day: "d1", hub: "A", h: 1, n: 5 }] },
      { x: "day", series: "hub", y: ["h", "n"] },
    );
    assert.deepEqual(out!.series, ["A, H", "A, N"]);
  });
  test("a link dimension uses its title; an empty value reads (Empty)", () => {
    const out = shapeSeries({ columns: [dim("hub", "link"), meas("h")], rows: [{ hub: { id: "1", title: "Alpha" }, h: 1 }, { hub: null, h: 2 }] }, { x: "hub", y: ["h"] });
    assert.deepEqual(out!.data.map((r) => r.hub), ["Alpha", "(Empty)"]);
  });
  test("defaults: x = first dimension, series = none, y = every measure; absent dimensions fall back", () => {
    const out = shapeSeries({ columns: [dim("hub"), meas("h"), meas("n")], rows: [{ hub: "A", h: 1, n: 2 }] }, undefined);
    assert.equal(out!.xKey, "hub");
    assert.deepEqual(out!.series, ["H", "N"]);
    // x names a dimension that group-by removed: fall back to the first dimension present
    const out2 = shapeSeries({ columns: [dim("hub"), meas("h")], rows: [{ hub: "A", h: 1 }] }, { x: "day", series: "gone", y: ["h", "missing"] });
    assert.equal(out2!.xKey, "hub");
    assert.deepEqual(out2!.series, ["H"]);
  });
  test("nothing to draw: no measure, no dimension, no rows, or chart none", () => {
    assert.equal(shapeSeries({ columns: [dim("hub")], rows: [{ hub: "A" }] }, undefined), null);
    assert.equal(shapeSeries({ columns: [meas("h")], rows: [{ h: 1 }] }, undefined), null);
    assert.equal(shapeSeries({ columns: [dim("hub"), meas("h")], rows: [] }, undefined), null);
    assert.equal(shapeSeries({ columns: [dim("hub"), meas("h")], rows: [{ hub: "A", h: 1 }] }, { chart: "none" }), null);
  });
  test("x keeps the order the rows arrive in (the chart query sorts them)", () => {
    const out = shapeSeries({ columns: [dim("day", "date"), meas("h")], rows: [{ day: "2026-10-02", h: 1 }, { day: "2026-10-01", h: 2 }] }, { x: "day", y: ["h"] });
    assert.deepEqual(out!.data.map((r) => r.day), ["2026-10-02", "2026-10-01"]);
  });
  test("a series value equal to the x key does not overwrite the x value", () => {
    const out = shapeSeries({ columns: [dim("day"), dim("hub"), meas("h")], rows: [{ day: "d1", hub: "day", h: 1 }] }, { x: "day", series: "hub", y: ["h"] });
    assert.equal(out!.xKey, "_day");
    assert.deepEqual(out!.series, ["day"]);
    assert.deepEqual(out!.data, [{ _day: "d1", day: 1 }]);
  });
});

describe("[reports] chart query", () => {
  const dims = [{ key: "day", type: "date" }, { key: "hub", type: "text" }];
  test("date x sorts by x ascending; groups by x and series", () => {
    assert.deepEqual(chartQuery({ x: "day", series: "hub" }, dims, ["h"]), { groupBy: ["day", "hub"], sorts: [{ column: "day", dir: "asc" }] });
  });
  test("other x sorts by the first measure descending; series equal to x is deduped", () => {
    assert.deepEqual(chartQuery({ x: "hub", series: "hub", y: ["n", "h"] }, dims, ["h", "n"]), { groupBy: ["hub"], sorts: [{ column: "n", dir: "desc" }] });
  });
  test("x falls back to the first dimension; no dimension or chart none gives null", () => {
    assert.deepEqual(chartQuery(undefined, dims, ["h"]), { groupBy: ["day"], sorts: [{ column: "day", dir: "asc" }] });
    assert.equal(chartQuery(undefined, [], ["h"]), null);
    assert.equal(chartQuery({ chart: "none" }, dims, ["h"]), null);
  });
});

describe("[reports] k_min blanked groups in the chart", () => {
  test("a blanked measure (null) is a gap, never a 0 or a low bar", () => {
    const cols = [
      { key: "hub", label: "Hub", kind: "dimension", type: "text", bucket: null, fn: null, unit: null },
      { key: "total", label: "Total", kind: "measure", type: "number", bucket: null, fn: "sum", unit: null },
    ] as unknown as ReportColumnDTO[];
    const out = shapeSeries({ columns: cols, rows: [{ hub: "H1", total: 60 }, { hub: "H2", total: null }, { hub: "H3", total: 15 }] }, undefined);
    assert.deepEqual(out!.data.map((r) => r.Total), [60, null, 15]);
  });
});
