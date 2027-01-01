import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PipelineStepResult, RunHistoryEntryDTO } from "@wb/types";
import { buildTimeline, orderSteps, runOverlay, stepsSummary } from "./timeline.ts";

const step = (stage: PipelineStepResult["stage"], status: PipelineStepResult["status"] = "passed", key?: string): PipelineStepResult => ({
  stage,
  status,
  durationMs: 1,
  ...(key ? { key } : {}),
});

const entry = (over: Partial<RunHistoryEntryDTO>): RunHistoryEntryDTO => ({
  id: "h1",
  kind: "transition",
  fromState: null,
  toState: null,
  transitionKey: null,
  actorKind: "user",
  actorId: "u1",
  note: null,
  input: null,
  changes: null,
  steps: null,
  createdAt: "2026-01-01T00:00:00.000000Z",
  ...over,
});

describe("[builder-ui] run timeline", () => {
  test("pipeline steps are shown in stage order, whatever order they arrive in; same-stage order is kept", () => {
    const shuffled = [step("post_actions"), step("checks", "passed", "b"), step("commit"), step("access"), step("checks", "failed", "a"), step("input")];
    assert.deepEqual(
      orderSteps(shuffled).map((s) => `${s.stage}${s.key ? ":" + s.key : ""}`),
      ["access", "input", "checks:b", "checks:a", "commit", "post_actions"],
    );
  });

  test("ordering does not mutate its input", () => {
    const input = [step("commit"), step("access")];
    orderSteps(input);
    assert.equal(input[0].stage, "commit");
  });

  test("entries are ordered by time, ties by arrival order", () => {
    const t = buildTimeline([
      entry({ id: "c", createdAt: "2026-01-01T00:00:02.000000Z" }),
      entry({ id: "a", createdAt: "2026-01-01T00:00:01.000000Z" }),
      entry({ id: "b1", createdAt: "2026-01-01T00:00:01.500000Z" }),
      entry({ id: "b2", createdAt: "2026-01-01T00:00:01.500000Z" }),
    ]);
    assert.deepEqual(t.map((e) => e.id), ["a", "b1", "b2", "c"]);
  });

  test("titles by kind; a transition uses its name from the graph, else its key", () => {
    const t = buildTimeline(
      [
        entry({ id: "1", kind: "start", toState: { key: "start", name: "Start" } }),
        entry({ id: "2", kind: "transition", transitionKey: "approve" }),
        entry({ id: "3", kind: "transition", transitionKey: "reject" }),
        entry({ id: "4", kind: "cancel" }),
        entry({ id: "5", kind: "timer", transitionKey: "approve" }),
        entry({ id: "6", kind: "signal" }),
        entry({ id: "7", kind: "assignment" }),
        entry({ id: "8", kind: "step" }),
        entry({ id: "9", kind: "migrated" }),
        entry({ id: "10", kind: "migrated", transitionKey: "approve" }),
      ],
      { transitionNames: { approve: "Approve" } },
    );
    assert.deepEqual(t.map((e) => e.title), ["Started", "Approve", "reject", "Cancelled", "Timer fired: Approve", "Signal received", "Assigned", "Step", "Imported", "Imported: Approve"]);
  });

  test("movement between states, and none when the state did not change", () => {
    const t = buildTimeline([
      entry({ id: "1", fromState: { key: "a", name: "A" }, toState: { key: "b", name: "B" } }),
      entry({ id: "2", fromState: { key: "b", name: "B" }, toState: { key: "b", name: "B" } }),
      entry({ id: "3", kind: "start", toState: { key: "a", name: "A" } }),
      entry({ id: "4", kind: "cancel" }),
    ]);
    assert.deepEqual(t.map((e) => e.movement), ["A → B", null, "→ A", null]);
  });

  test("a failed step marks the entry failed; the summary counts by status", () => {
    const t = buildTimeline([entry({ steps: [step("access"), step("checks", "failed", "limit"), step("checks", "warned"), step("post_actions", "queued")] })]);
    assert.equal(t[0].failed, true);
    assert.deepEqual(t[0].summary, { passed: 1, failed: 1, warned: 1, skipped: 0, queued: 1 });
    assert.deepEqual(stepsSummary(null), { passed: 0, failed: 0, warned: 0, skipped: 0, queued: 0 });
    assert.equal(buildTimeline([entry({ steps: null })])[0].failed, false);
    assert.deepEqual(buildTimeline([entry({ steps: null })])[0].steps, []);
  });

  test("input and changes are flagged only when present", () => {
    const t = buildTimeline([entry({ id: "1", input: { note: "x" }, changes: null }), entry({ id: "2", input: null, changes: { amount: 1 } }), entry({ id: "3" })]);
    assert.deepEqual(t.map((e) => [e.hasInput, e.hasChanges]), [[true, false], [false, true], [false, false]]);
  });

  test("the actor is 'You' for the caller, else its kind", () => {
    const t = buildTimeline([entry({ id: "1", actorId: "me" }), entry({ id: "2", actorId: "other" }), entry({ id: "3", actorKind: "system", actorId: null })], { meUserId: "me" });
    assert.deepEqual(t.map((e) => e.actor), ["You", "user", "system"]);
  });

  test("overlay for the canvas: visited states, traversed transitions and the current state", () => {
    const o = runOverlay(
      [
        entry({ id: "1", kind: "start", toState: { key: "start", name: "Start" } }),
        entry({ id: "2", kind: "transition", transitionKey: "go", fromState: { key: "start", name: "S" }, toState: { key: "mid", name: "M" } }),
        entry({ id: "3", kind: "cancel" }),
      ],
      { key: "mid", name: "M" },
      "running",
    );
    assert.deepEqual([...o.visited].sort(), ["mid", "start"]);
    assert.deepEqual([...o.traversed], ["go"]);
    assert.equal(o.current, "mid");
    assert.equal(o.status, "running");
    assert.equal(runOverlay([], null, "cancelled").current, null);
  });
});
