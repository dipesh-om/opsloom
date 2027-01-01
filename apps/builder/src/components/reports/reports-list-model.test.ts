import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ReportSummaryDTO } from "../../lib/reports-dto.ts";
import { filterReports, formatIst, reportRow, statusLabel, suggestReportKey } from "./reports-list-model.ts";

const report = (p: Partial<ReportSummaryDTO> = {}): ReportSummaryDTO => ({
  id: "r1",
  key: "vehicle_utilisation",
  name: "Vehicle utilisation",
  description: null,
  source: "vehicles",
  status: "ready",
  lastRefreshAt: "2026-10-04T00:31:10Z",
  nextRefreshAt: "2026-10-05T00:30:00Z",
  rows: 52340,
  ...p,
});

describe("[builder-ui] reports list model", () => {
  test("times are shown in IST (UTC+5:30), not the browser zone", () => {
    assert.equal(formatIst("2026-10-04T00:30:00Z"), "4 Oct 2026, 06:00 IST");
    assert.equal(formatIst("2026-10-04T20:00:00Z"), "5 Oct 2026, 01:30 IST");
    assert.equal(formatIst(null), "Never");
    assert.equal(formatIst("garbage"), "Never");
  });

  test("a row has name, source, status, last and next refresh and rows", () => {
    const row = reportRow(report());
    assert.deepEqual(row, {
      source: "vehicles",
      status: "Ready",
      lastRefresh: "4 Oct 2026, 06:01 IST",
      nextRefresh: "5 Oct 2026, 06:00 IST",
      rows: "52,340",
    });
  });

  test("a draft has no refresh, no schedule and no rows", () => {
    const row = reportRow(report({ status: "draft", lastRefreshAt: null, nextRefreshAt: null, rows: null }));
    assert.deepEqual(row, { source: "vehicles", status: "Draft", lastRefresh: "Never", nextRefresh: "Not scheduled", rows: "–" });
  });

  test("status labels", () => {
    assert.equal(statusLabel("building"), "Building");
    assert.equal(statusLabel("broken"), "Broken");
  });

  test("search by key or name", () => {
    const list = [report(), report({ id: "r2", key: "hub_count", name: "Vehicles by hub" })];
    assert.deepEqual(filterReports(list, "HUB").map((r) => r.id), ["r2"]);
    assert.equal(filterReports(list, "").length, 2);
  });

  test("a suggested key matches the report key pattern, 2-40 characters, no double underscore", () => {
    const re = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
    for (const name of ["Vehicle utilisation", "  A  ", "9 lives", "x".repeat(80), "Hub / City — 2026"]) {
      const key = suggestReportKey(name);
      assert.match(key, re, name);
      assert.ok(key.length >= 2 && key.length <= 40, name);
      assert.ok(!key.includes("__"), name);
    }
  });
});
