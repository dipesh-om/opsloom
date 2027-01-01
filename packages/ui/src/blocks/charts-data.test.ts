import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { capSeries, chooseChartKind, isDateAxis, MAX_SERIES, OTHER_KEY, seriesDash, formatTick, chartSummary } from "./charts-data.ts";

describe("[builder-ui] chart data helpers", () => {
  test("keeps up to 12 series untouched", () => {
    const rows = [{ x: "a", s1: 1, s2: 2 }];
    const out = capSeries(rows, ["s1", "s2"], "x");
    assert.deepEqual(out.series, ["s1", "s2"]);
    assert.deepEqual(out.rows, rows);
  });

  test("folds series beyond 12 into Other by summing, keeping the largest 12", () => {
    const keys = Array.from({ length: 15 }, (_, i) => `s${i}`);
    const rows = [
      { x: "a", ...Object.fromEntries(keys.map((k, i) => [k, i + 1])) },
      { x: "b", ...Object.fromEntries(keys.map((k) => [k, 1])) },
    ];
    const out = capSeries(rows, keys, "x");
    assert.equal(MAX_SERIES, 12);
    assert.equal(out.series.length, 13);
    assert.equal(out.series[12], OTHER_KEY);
    assert.equal(OTHER_KEY, "Other");
    // s0,s1,s2 are the three smallest (1,2,3 in row a; 1 each in b)
    assert.ok(!out.series.slice(0, 12).includes("s0"));
    assert.equal(out.rows[0]![OTHER_KEY], 1 + 2 + 3);
    assert.equal(out.rows[1]![OTHER_KEY], 3);
    assert.equal(out.rows[0]!["s0"], undefined);
    assert.equal(out.rows[0]!.x, "a");
  });

  test("non-numeric cells count as zero when folding", () => {
    const keys = Array.from({ length: 14 }, (_, i) => `s${i}`);
    const rows = [{ x: "a", s0: null, s1: 4, ...Object.fromEntries(keys.slice(2).map((k) => [k, 10])) }];
    const out = capSeries(rows as never, keys, "x");
    assert.equal(out.rows[0]![OTHER_KEY], 4);
  });

  test("numeric strings count as numbers when ranking and folding", () => {
    const keys = Array.from({ length: 16 }, (_, i) => `s${i}`);
    const rows = [{ x: "a", s0: "12", s1: "3.5", s2: "abc", s3: "Infinity", ...Object.fromEntries(keys.slice(4).map((k) => [k, 100])) }];
    const out = capSeries(rows as never, keys, "x");
    assert.equal(out.rows[0]![OTHER_KEY], 15.5);
  });

  test("a real series named Other gets a unique fold key and is not overwritten", () => {
    const keys = ["Other", ...Array.from({ length: 13 }, (_, i) => `s${i}`)];
    const rows = [{ x: "a", Other: 1000, ...Object.fromEntries(keys.slice(1).map((k, i) => [k, i + 1])) }];
    const out = capSeries(rows, keys, "x");
    assert.equal(out.otherKey, "Other (2)");
    assert.equal(out.series[out.series.length - 1], "Other (2)");
    assert.equal(out.rows[0]!["Other"], 1000);
    assert.equal(out.rows[0]!["Other (2)"], 3);
    assert.equal(new Set(out.series).size, out.series.length);
  });

  test("ranks series by absolute total", () => {
    const keys = Array.from({ length: 13 }, (_, i) => `s${i}`);
    const rows = [{ x: "a", ...Object.fromEntries(keys.map((k) => [k, 5])), s0: -100 }];
    const out = capSeries(rows, keys, "x");
    assert.ok(out.series.includes("s0"));
    assert.ok(!out.series.slice(0, 12).includes("s12"));
  });

  test("a date x-axis uses a line chart, otherwise bars", () => {
    assert.equal(isDateAxis(["2026-09-01", "2026-09-02"]), true);
    assert.equal(isDateAxis(["2026-09-01T10:00:00Z", "2026-09-02T10:00:00Z"]), true);
    assert.equal(isDateAxis(["open", "closed"]), false);
    assert.equal(isDateAxis(["2026-09-01", "closed"]), false);
    assert.equal(isDateAxis([]), false);
    assert.equal(chooseChartKind(["2026-09-01", "2026-09-02"]), "line");
    assert.equal(chooseChartKind(["open", "closed"]), "bar");
  });

  test("series differ by dash pattern, not colour alone", () => {
    assert.equal(seriesDash(0), undefined);
    assert.equal(seriesDash(1), "6 3");
    assert.equal(seriesDash(2), "2 3");
    assert.equal(seriesDash(3), undefined);
  });

  test("axis ticks are compact", () => {
    assert.equal(formatTick(950), "950");
    assert.equal(formatTick(1200), "1.2K");
    assert.equal(formatTick(2_500_000), "2.5M");
    assert.equal(formatTick(0.25), "0.25");
    assert.equal(formatTick(-1200), "-1.2K");
  });

  test("tick rounding promotes the unit and non-numbers pass through", () => {
    assert.equal(formatTick(999_999), "1M");
    assert.equal(formatTick(999_999_999), "1B");
    assert.equal(formatTick("Mon" as unknown as number), "Mon");
  });

  test("summary names the chart, series and x range", () => {
    const rows = [{ d: "2026-01", a: 1, b: 2 }, { d: "2026-02", a: 3, b: 4 }];
    assert.equal(chartSummary(rows, ["a", "b"], "d"), "Chart of a, b by d, 2 points, 2026-01 to 2026-02");
    assert.equal(chartSummary([], ["a"], "d"), "Chart of a by d, no data");
    assert.equal(chartSummary([{ a: 1 }], ["a"], "d"), "Chart of a by d, 1 point");
    assert.equal(chartSummary([{ d: null, a: 1 }, { d: "x", a: 2 }], ["a"], "d"), "Chart of a by d, 2 points");
  });
});
