import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ReportDefinition } from "@wb/types";
import { formatMeasure, freshnessText, istClock, unitOf } from "./format.ts";

type Measure = ReportDefinition["measures"][number];
const NOW = "2026-10-04T05:00:00Z";
const sum = (extra: Partial<{ divideBy: number }> = {}): Measure => ({ key: "h", label: "H", fn: "sum", ref: "x", ...extra });

describe("[reports] units", () => {
  test("unitOf: percent, hours (divideBy 3600), count, plain", () => {
    assert.equal(unitOf({ key: "p", label: "P", fn: "percent", numerator: "a", denominator: "b" }), "percent");
    assert.equal(unitOf(sum({ divideBy: 3600 })), "hours");
    assert.equal(unitOf({ key: "c", label: "C", fn: "count" }), "count");
    assert.equal(unitOf(sum()), "number");
    assert.equal(unitOf(undefined), "number");
  });
  test("hours and percent to 1 decimal place", () => {
    assert.equal(formatMeasure(12.345, "hours"), "12.3");
    assert.equal(formatMeasure(12, "hours"), "12.0");
    assert.equal(formatMeasure(45.25, "percent"), "45.3%");
    assert.equal(formatMeasure(0, "percent"), "0.0%");
  });
  test("counts are integers with grouping; null is empty; strings pass through", () => {
    assert.equal(formatMeasure(1234567, "count"), "1,234,567");
    assert.equal(formatMeasure(null, "hours"), "");
    assert.equal(formatMeasure("7", "number"), "7");
  });
  test("a numeric string from the server is formatted too", () => {
    assert.equal(formatMeasure("3.14159", "hours"), "3.1");
  });
});

describe("[reports] IST freshness", () => {
  test("istClock reads the instant in Asia/Kolkata as HH:MM", () => {
    assert.equal(istClock("2026-10-04T00:32:00Z"), "06:02");
    assert.equal(istClock("2026-10-04T01:30:00Z"), "07:00");
    assert.equal(istClock("nope"), null);
  });
  test("ready: Refreshed … IST · next … IST", () => {
    const t = freshnessText({ refreshedAt: "2026-10-04T00:32:00Z", nextRefreshAt: "2026-10-04T01:30:00Z", failed: false, stale: false, failedAt: null, now: NOW });
    assert.deepEqual(t, { tone: "ok", text: "Refreshed 06:02 IST · next 07:00 IST" });
  });
  test("no schedule: no next part", () => {
    assert.equal(freshnessText({ refreshedAt: "2026-10-04T00:32:00Z", nextRefreshAt: null, failed: false, stale: false, failedAt: null, now: NOW }).text, "Refreshed 06:02 IST");
  });
  test("a date other than the day of the next refresh is shown", () => {
    const t = freshnessText({ refreshedAt: "2026-10-04T00:32:00Z", nextRefreshAt: "2026-10-06T01:30:00Z", failed: false, stale: false, failedAt: null, now: NOW });
    assert.equal(t.text, "Refreshed 06:02 IST · next Tue 6 Oct 07:00 IST");
  });
  test("failed refresh warns and names the data it shows", () => {
    const t = freshnessText({ refreshedAt: "2026-10-03T23:30:00Z", nextRefreshAt: null, failed: true, stale: true, failedAt: "2026-10-04T00:30:00Z", now: NOW });
    assert.deepEqual(t, { tone: "warning", text: "Refresh failed at 06:00 IST; showing data from 05:00 IST" });
  });
  test("failed with no data yet", () => {
    assert.equal(freshnessText({ refreshedAt: null, nextRefreshAt: null, failed: true, stale: false, failedAt: "2026-10-04T00:30:00Z", now: NOW }).text, "Refresh failed at 06:00 IST; no data yet");
  });
  test("stale without a known failure", () => {
    const t = freshnessText({ refreshedAt: "2026-10-03T23:30:00Z", nextRefreshAt: null, failed: false, stale: true, failedAt: null, now: NOW });
    assert.deepEqual(t, { tone: "warning", text: "Data may be out of date; last refreshed 05:00 IST" });
  });
  test("never refreshed", () => {
    assert.deepEqual(freshnessText({ refreshedAt: null, nextRefreshAt: null, failed: false, stale: false, failedAt: null, now: NOW }), { tone: "warning", text: "Not refreshed yet" });
  });
  test("a refresh from another IST day names the day", () => {
    const t = freshnessText({ refreshedAt: "2026-10-01T00:32:00Z", nextRefreshAt: null, failed: false, stale: true, failedAt: null, now: NOW });
    assert.equal(t.text, "Data may be out of date; last refreshed Thu 1 Oct 06:02 IST");
    const f = freshnessText({ refreshedAt: "2026-10-01T00:32:00Z", nextRefreshAt: null, failed: true, stale: true, failedAt: "2026-10-04T00:30:00Z", now: NOW });
    assert.equal(f.text, "Refresh failed at 06:00 IST; showing data from Thu 1 Oct 06:02 IST");
  });
  test("the IST day decides, not UTC", () => {
    // 2026-10-03T19:00Z is 00:30 IST on the 4th: same day as now (4th IST), no date
    assert.equal(freshnessText({ refreshedAt: "2026-10-03T19:00:00Z", nextRefreshAt: null, failed: false, stale: false, failedAt: null, now: NOW }).text, "Refreshed 00:30 IST");
  });
  test("failedAt on another day names the day; next is compared with now", () => {
    const f = freshnessText({ refreshedAt: null, nextRefreshAt: null, failed: true, stale: false, failedAt: "2026-10-02T00:30:00Z", now: NOW });
    assert.equal(f.text, "Refresh failed at Fri 2 Oct 06:00 IST; no data yet");
    const ok = freshnessText({ refreshedAt: "2026-10-04T00:32:00Z", nextRefreshAt: "2026-10-05T01:30:00Z", failed: false, stale: false, failedAt: null, now: NOW });
    assert.equal(ok.text, "Refreshed 06:02 IST · next Mon 5 Oct 07:00 IST");
    const sameDay = freshnessText({ refreshedAt: "2026-10-01T00:32:00Z", nextRefreshAt: "2026-10-04T01:30:00Z", failed: false, stale: false, failedAt: null, now: NOW });
    assert.equal(sameDay.text, "Refreshed Thu 1 Oct 06:02 IST · next 07:00 IST");
  });
});
