import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ReportColumnDTO } from "@wb/types";
import { buildPivot, sumDecimals } from "./pivot.ts";

const km: ReportColumnDTO = { key: "km", label: "Km", kind: "measure", type: "number", bucket: null, fn: "sum", unit: null };
const avg: ReportColumnDTO = { ...km, key: "avg", fn: "avg" };

describe("[reports] pivot", () => {
  test("decimals add exactly, with signs and different scales", () => {
    assert.equal(sumDecimals(["0.1", "0.2"]), "0.3");
    assert.equal(sumDecimals(["10.05", "10.05", "0.1"]), "20.20");
    assert.equal(sumDecimals(["1", "-1.5"]), "-0.5");
    assert.equal(sumDecimals(["-0.5", "0.5"]), "0.0");
    assert.equal(sumDecimals([null, "x", 2]), "2");
    assert.equal(sumDecimals([null]), null);
  });
  const result = {
    rows: [
      { hub: "H1", grade: "A", km: "0.30", avg: "0.15" },
      { hub: "H1", grade: "B", km: "0.30", avg: "0.30" },
      { hub: "H2", grade: "A", km: "20.10", avg: "10.05" },
      { hub: null, grade: "B", km: null, avg: null },
    ],
    drills: ["d1", "d2", "d3", "d4"],
  };
  test("rows and columns in first-seen order; a missing combination is an empty cell; drills follow the cells", () => {
    const p = buildPivot(result, "hub", "grade", km);
    assert.deepEqual(p.rowLabels, ["H1", "H2", "(Empty)"]);
    assert.deepEqual(p.colLabels, ["A", "B"]);
    assert.deepEqual(p.cell(0, 1), { value: "0.30", drill: "d2" });
    assert.deepEqual(p.cell(1, 1), { value: null, drill: null });
    assert.equal(p.cell(2, 1).drill, "d4");
  });
  test("totals are exact for count and sum, and absent for an average", () => {
    const p = buildPivot(result, "hub", "grade", km);
    assert.deepEqual(p.rowTotals, ["0.60", "20.10", null]);
    assert.deepEqual(p.colTotals, ["20.40", "0.30"]);
    const a = buildPivot(result, "hub", "grade", avg);
    assert.equal(a.rowTotals, null);
    assert.equal(a.colTotals, null);
  });
});
