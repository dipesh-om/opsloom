import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InflowRun } from "@wb/types";
import { recentImports } from "./recent-imports.ts";

const run = (id: string, p: Partial<InflowRun> = {}): InflowRun => ({
  id,
  syncId: "s1",
  trigger: "csv",
  status: "succeeded",
  lastProgressAt: null,
  startedAt: "2026-11-25T10:00:00.000Z",
  finishedAt: "2026-11-25T10:00:05.000Z",
  pages: 1,
  rowsInserted: 3,
  rowsUpdated: 1,
  rowsUnchanged: 0,
  rowsFailed: 0,
  error: null,
  cursorBefore: null,
  cursorAfter: null,
  ...p,
});

describe("[ops-ui] recent imports list", () => {
  test("keeps CSV runs, newest first, at most five, each with its outcome and counts", () => {
    const runs = [1, 2, 3, 4, 5, 6, 7].map((i) => run(`r${i}`, { startedAt: `2026-11-25T10:0${i}:00.000Z` }));
    const out = recentImports([...runs, run("manual", { trigger: "manual" })]);
    assert.deepEqual(out.map((r) => r.id), ["r7", "r6", "r5", "r4", "r3"]);
    assert.deepEqual(out[0], { id: "r7", startedAt: "2026-11-25T10:07:00.000Z", outcome: "Finished", counts: "inserted 3 · updated 1 · unchanged 0 · failed 0", active: false, check: false });
  });

  test("a run in progress is marked active; a failed one carries the cut error", () => {
    const [a, b] = recentImports([run("a", { status: "running", startedAt: "2026-11-25T11:00:00.000Z" }), run("b", { status: "failed", error: "boom" })]);
    assert.equal(a!.active, true);
    assert.equal(b!.outcome, "Failed: boom");
  });

  test("a check (dry run) is marked, so it is not mistaken for rows that were written", () => {
    const [c, i] = recentImports([run("c", { dryRun: true, startedAt: "2026-11-25T12:00:00.000Z" }), run("i")]);
    assert.deepEqual([c!.check, i!.check], [true, false]);
  });

  test("a check reads \"Check finished\" in plain words, a failed one says check too", () => {
    const [ok, bad] = recentImports([run("c", { dryRun: true, startedAt: "2026-11-25T12:00:00.000Z" }), run("d", { dryRun: true, status: "failed", error: "boom" })]);
    assert.equal(ok!.outcome, "Check finished");
    assert.equal(bad!.outcome, "Check: Failed: boom");
    assert.equal(ok!.counts, "Would add 3, update 1, leave 0 unchanged, 0 failed");
  });

  test("a run that has not started yet (no start time) is the newest and is never cut", () => {
    const old = [1, 2, 3, 4, 5].map((i) => run(`r${i}`, { startedAt: `2026-11-25T10:0${i}:00.000Z` }));
    const out = recentImports([...old, run("new", { status: "queued", startedAt: null })]);
    assert.equal(out[0]!.id, "new");
    assert.equal(out.length, 5);
  });

  test("nothing yields an empty list", () => assert.deepEqual(recentImports([]), []));
});
