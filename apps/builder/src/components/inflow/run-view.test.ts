import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InflowRunDetailDTOSchema, InflowRunSchema, PlatformHttpError, type InflowRun, type InflowRunError } from "@wb/types";
import { canCancelRun, cursorText, newlyFinished, refusalText, runnable, runTriggerLabel, errorGroups, historyLimit, isActiveRun, runDuration, runOutcome, sampleText, TERMINAL_STATUSES } from "./run-view.ts";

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
const err = (i: number, p: Partial<InflowRunError> = {}): InflowRunError => ({ id: `e${i}`, runId: "r1", rowRef: `row ${i}`, reason: "amount: expected number", sample: { amount: "oops" }, ...p });

describe("[builder-ui] inflow run view", () => {
  test("the fixtures are valid frozen DTOs", () => {
    assert.equal(InflowRunSchema.safeParse(run()).success, true);
    assert.equal(InflowRunDetailDTOSchema.safeParse({ run: run(), errors: [err(1)] }).success, true);
  });

  test("queued, running and paused runs are active; the rest are finished", () => {
    for (const s of ["queued", "running", "paused"] as const) assert.equal(isActiveRun(s), true, s);
    for (const s of TERMINAL_STATUSES) assert.equal(isActiveRun(s), false, s);
    assert.deepEqual([...TERMINAL_STATUSES].sort(), ["cancelled", "failed", "partial", "succeeded"]);
  });

  test("cancel is offered only for an active run and only with manage_inflow", () => {
    assert.equal(canCancelRun(run({ status: "running" }), true), true);
    assert.equal(canCancelRun(run({ status: "queued" }), true), true);
    assert.equal(canCancelRun(run({ status: "paused" }), true), true);
    assert.equal(canCancelRun(run({ status: "running" }), false), false);
    assert.equal(canCancelRun(run({ status: "succeeded" }), true), false);
    assert.equal(canCancelRun(run({ status: "cancelled" }), true), false);
  });

  test("a run error is truncated so a long upstream message cannot take over the row", () => {
    const s = runOutcome(run({ status: "failed", error: "x".repeat(1000) }));
    assert.ok(s.length < 400, String(s.length));
    assert.ok(s.endsWith("…"));
  });

  test("the trigger reads in words; an unknown one is shown as sent, cut short", () => {
    assert.deepEqual(["manual", "schedule", "webhook", "csv"].map((t) => runTriggerLabel(t)), ["Manual", "Schedule", "Webhook", "CSV import"]);
    assert.equal(runTriggerLabel("x".repeat(100)).length, 25);
    // a CSV check (dry run) is not the import: its counts are what an import would do
    assert.equal(runTriggerLabel("csv", true), "CSV check (nothing written)");
    assert.equal(runTriggerLabel("csv", false), "CSV import");
  });

  test("cursor text shows before and after, or a dash", () => {
    assert.equal(cursorText(run({ cursorBefore: "a", cursorAfter: "b" })), "a → b");
    assert.equal(cursorText(run({ cursorBefore: null, cursorAfter: "b" })), "start → b");
    assert.equal(cursorText(run({ cursorBefore: "a", cursorAfter: null })), "a → unchanged");
    assert.equal(cursorText(run({ cursorBefore: null, cursorAfter: null })), "-");
  });

  test("duration is null until both times are known, then in seconds or minutes", () => {
    assert.equal(runDuration(run({ finishedAt: null })), null);
    assert.equal(runDuration(run({ startedAt: null })), null);
    assert.equal(runDuration(run()), "5 s");
    assert.equal(runDuration(run({ finishedAt: "2026-09-01T10:02:05.000Z" })), "2 min 5 s");
    assert.equal(runDuration(run({ finishedAt: "2026-09-01T09:00:00.000Z" })), null, "a finish before the start is not shown");
  });

  test("history limit grows by a page and never past the cap", () => {
    assert.equal(historyLimit(0), 20);
    assert.equal(historyLimit(1), 40);
    assert.equal(historyLimit(100), 100);
  });
});

describe("[builder-ui] inflow run errors", () => {
  test("errors group by reason with counts, most frequent first, keeping the first row refs", () => {
    const errors = [err(1), err(2, { reason: "name: required" }), err(3), err(4), err(5, { reason: "name: required" })];
    const g = errorGroups(errors);
    assert.deepEqual(
      g.groups.map((x) => [x.reason, x.count]),
      [
        ["amount: expected number", 3],
        ["name: required", 2],
      ],
    );
    assert.deepEqual(
      g.groups[0]!.items.map((i) => i.rowRef),
      ["row 1", "row 3", "row 4"],
    );
    assert.equal(g.total, 5);
    assert.equal(g.hiddenGroups, 0);
  });

  test("each group lists at most 5 examples and says how many more there are", () => {
    const g = errorGroups(Array.from({ length: 12 }, (_, i) => err(i)));
    assert.equal(g.groups[0]!.items.length, 5);
    assert.equal(g.groups[0]!.more, 7);
  });

  test("at most 20 groups are listed; the rest are counted", () => {
    const g = errorGroups(Array.from({ length: 25 }, (_, i) => err(i, { reason: `reason ${i}` })));
    assert.equal(g.groups.length, 20);
    assert.equal(g.hiddenGroups, 5);
    assert.equal(g.total, 25);
  });

  test("a null row ref reads as a dash and an over-long reason is truncated", () => {
    const g = errorGroups([err(1, { rowRef: null, reason: "r".repeat(600) })]);
    assert.equal(g.groups[0]!.items[0]!.rowRef, "-");
    assert.ok(g.groups[0]!.reason.length <= 301);
    assert.ok(g.groups[0]!.reason.endsWith("…"));
  });

  test("no errors is an empty summary", () => assert.deepEqual(errorGroups([]), { groups: [], total: 0, hiddenGroups: 0 }));

  test("a sample is shown as compact JSON text, truncated, never as markup", () => {
    assert.equal(sampleText({ amount: "oops" }), '{"amount":"oops"}');
    assert.equal(sampleText("<img src=x onerror=alert(1)>"), '"<img src=x onerror=alert(1)>"');
    assert.equal(sampleText(null), "");
    assert.equal(sampleText(undefined), "");
    const long = sampleText({ a: "x".repeat(2000) });
    assert.ok(long.length <= 501);
    assert.ok(long.endsWith("…"));
  });

  test("a sample that cannot be serialised is described, not thrown", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.equal(sampleText(cyclic), "(not shown)");
    assert.equal(sampleText(10n), "(not shown)");
  });
});

describe("[builder-ui] inflow run actions", () => {
  test("runnable: not csv, not webhook, enabled, table not archived, and the connection kind is known", () => {
    const ok = { trigger: "manual" as const, enabled: true };
    assert.equal(runnable(ok, "rest", false), true);
    assert.equal(runnable({ trigger: "schedule", enabled: true }, "rest", false), true);
    assert.equal(runnable(ok, "csv", false), false);
    assert.equal(runnable({ trigger: "webhook", enabled: true }, "webhook", false), false);
    assert.equal(runnable({ ...ok, enabled: false }, "rest", false), false);
    assert.equal(runnable(ok, "rest", true), false);
    assert.equal(runnable(ok, undefined, false), false);
  });

  test("newlyFinished lists runs that were active and are now terminal", () => {
    const before = new Set(["a", "b"]);
    assert.deepEqual(newlyFinished(before, [run({ id: "a", status: "succeeded" }), run({ id: "b", status: "running" }), run({ id: "c", status: "failed" })]), ["a"]);
    assert.deepEqual(newlyFinished(new Set(), [run({ status: "running" })]), []);
  });

  test("refusals show their title, and the limit when the server names one", () => {
    assert.equal(refusalText(new PlatformHttpError(409, "sync_running", "x")), "A sync is already running");
    assert.equal(refusalText(new PlatformHttpError(429, "quota_exceeded", "x")), "The workspace quota is used up");
    assert.equal(refusalText(new PlatformHttpError(429, "quota_exceeded", "x", { limit: 60, quota: "runs_per_hour" })), "The workspace quota is used up (limit 60, runs_per_hour)");
    assert.equal(refusalText(new PlatformHttpError(409, "sync_running", "x", { runId: "r" })), "A sync is already running");
    assert.equal(refusalText(new Error("select 1")), "Something went wrong");
  });
});
