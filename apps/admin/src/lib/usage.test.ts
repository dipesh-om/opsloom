import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { OutboxBacklogDTO, WorkspaceUsageDTO } from "@wb/types";
import { chartRows, dayLabel, dayPoints, hourLabel, hourPoints, lagTone, laggingCount, overQuota, peakSummary } from "./usage.ts";

const usage = (over: Partial<WorkspaceUsageDTO> = {}): WorkspaceUsageDTO => ({
  quotas: { rowsPerDay: 5000, maxSyncs: 7, runsPerHour: 30 },
  syncs: 1,
  days: [{ day: "2026-10-11", rows: 0 }, { day: "2026-10-12", rows: 6000 }, { day: "2026-10-13", rows: 1250 }],
  hours: [{ hour: "2026-10-13T08:00:00.000Z", runs: 2 }, { hour: "2026-10-13T09:00:00.000Z", runs: 0 }],
  ...over,
});

describe("[platform-admin] usage helpers", () => {
  test("labels are short UTC dates and hours", () => {
    assert.equal(dayLabel("2026-10-13"), "10-13");
    assert.equal(hourLabel("2026-10-13T09:00:00.000Z"), "10-13 09h");
    assert.equal(hourLabel("garbage"), "garbage");
  });
  test("chart rows carry the used column and the quota line; a quota of 0 (unlimited) draws none", () => {
    assert.deepEqual(chartRows(dayPoints(usage()), "Rows")[1], { label: "10-12", Rows: 6000, Quota: 5000 });
    assert.deepEqual(chartRows(hourPoints(usage({ quotas: { rowsPerDay: 0, maxSyncs: 0, runsPerHour: 0 } })), "Runs")[0], { label: "10-13 08h", Runs: 2 });
  });
  test("the summary names the peak, its share of the quota and the total", () => {
    assert.equal(peakSummary(dayPoints(usage()), "rows"), "Peak 6,000 rows at 10-12 (120% of the 5,000 quota); 7,250 in total.");
    assert.equal(peakSummary(hourPoints(usage({ hours: [{ hour: "2026-10-13T08:00:00.000Z", runs: 0 }] })), "runs"), "No runs in this window.");
    assert.equal(peakSummary([], "runs"), "No runs recorded.");
    assert.match(peakSummary(hourPoints(usage({ quotas: { rowsPerDay: 0, maxSyncs: 0, runsPerHour: 0 } })), "runs"), /no quota set/);
  });
  test("buckets over quota are counted", () => {
    assert.equal(overQuota(dayPoints(usage())), 1);
    assert.equal(overQuota(hourPoints(usage())), 0);
  });
  test("lag tone: under a minute is fine, a minute warns, five minutes is a problem, none is neutral", () => {
    assert.deepEqual([null, 0, 59, 60, 299, 300].map(lagTone), ["neutral", "success", "success", "warning", "warning", "danger"]);
  });
  test("lagging count", () => {
    const row = (s: number | null): OutboxBacklogDTO => ({ workspaceId: "w", workspaceSlug: "w", queue: "wb_jobs", pending: 1, dispatched: 0, oldestPendingSeconds: s, oldestDispatchedSeconds: null });
    assert.equal(laggingCount([row(null), row(10), row(60), row(900)]), 2);
  });
});
