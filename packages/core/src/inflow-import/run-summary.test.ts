import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InflowRun } from "@wb/types";
import { runCountsText, runOutcome } from "./run-summary.ts";

const run = (p: Partial<InflowRun> = {}): InflowRun => ({
  id: "r1",
  syncId: "s1",
  trigger: "manual",
  status: "succeeded",
  lastProgressAt: null,
  startedAt: "2026-09-01T10:00:00.000Z",
  finishedAt: "2026-09-01T10:00:05.000Z",
  pages: 3,
  rowsInserted: 250,
  rowsUpdated: 2,
  rowsUnchanged: 1,
  rowsFailed: 0,
  error: null,
  cursorBefore: null,
  cursorAfter: "2026-09-05T00:00:00Z",
  ...p,
});

describe("[inflow] run summary", () => {
  test("run counts read inserted, updated, unchanged and failed in that order", () => {
    assert.equal(runCountsText(run()), "inserted 250 · updated 2 · unchanged 1 · failed 0");
    assert.equal(runCountsText(run({ rowsInserted: 0, rowsUpdated: 0, rowsUnchanged: 0, rowsFailed: 4 })), "inserted 0 · updated 0 · unchanged 0 · failed 4");
  });

  test("an outcome sentence for every status; partial says how many rows failed", () => {
    assert.equal(runOutcome(run({ status: "queued" })), "Waiting to start");
    assert.equal(runOutcome(run({ status: "running" })), "Running: page 3");
    assert.equal(runOutcome(run({ status: "paused" })), "Paused: waiting for capacity, it resumes by itself");
    assert.equal(runOutcome(run({ status: "succeeded" })), "Finished");
    assert.equal(runOutcome(run({ status: "partial", rowsFailed: 1 })), "Finished with 1 failed row");
    assert.equal(runOutcome(run({ status: "partial", rowsFailed: 7 })), "Finished with 7 failed rows");
    assert.equal(runOutcome(run({ status: "failed", error: "boom" })), "Failed: boom");
    assert.equal(runOutcome(run({ status: "failed", error: null })), "Failed");
    assert.equal(runOutcome(run({ status: "cancelled" })), "Cancelled");
  });
});
