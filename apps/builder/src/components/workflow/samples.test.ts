import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PipelineStepResult, WorkflowSample, WorkflowSampleRunResult } from "@wb/types";
import { expectedFromSteps, nameProblem, runOutcomeLabel, runSummary, sampleNotes, saveBody } from "./samples.ts";

const step = (stage: PipelineStepResult["stage"], status: PipelineStepResult["status"]): PipelineStepResult => ({ stage, status, durationMs: 1 });
const sample = (o: Partial<WorkflowSample>): WorkflowSample => ({ hiddenColumns: [], maskedColumns: [], maskedInputKeys: [], recordedCalls: {}, unrecordedCalls: [], snapshotRestricted: false, ...o }) as WorkflowSample;
const result = (outcome: WorkflowSampleRunResult["outcome"]): WorkflowSampleRunResult => ({ sampleId: outcome, name: outcome, transitionKey: "t", outcome, committed: null, stages: [] });

describe("[builder-ui] saved samples", () => {
  test("expected outcome from a dry run: committed when nothing failed, one status per judged stage", () => {
    const e = expectedFromSteps([step("access", "passed"), step("checks", "failed"), step("checks", "passed"), step("commit", "skipped"), step("post_actions", "skipped")]);
    assert.deepEqual(e, { committed: false, stages: { access: "passed", checks: "failed" } });
    assert.deepEqual(expectedFromSteps([step("access", "passed"), step("transforms", "warned")]), { committed: true, stages: { access: "passed", transforms: "warned" } });
  });
  test("an empty dry run expects nothing it could judge", () => {
    assert.deepEqual(expectedFromSteps([]), { committed: true, stages: {} });
    assert.deepEqual(expectedFromSteps([step("checks", "queued")]).stages, { checks: "queued" });
  });
  test("the name must be 1..80 characters after trimming", () => {
    assert.equal(nameProblem("  "), "Give the sample a name");
    assert.equal(nameProblem("a".repeat(81)), "Use 80 characters or fewer");
    assert.equal(nameProblem(" ok "), null);
  });
  test("notes tell what a sample cannot show or run", () => {
    assert.deepEqual(sampleNotes(sample({})), []);
    assert.deepEqual(sampleNotes(sample({ snapshotRestricted: true })), ["Row data is restricted to its creator"]);
    assert.deepEqual(sampleNotes(sample({ maskedInputKeys: ["token"] })), ["1 input value is masked (•••): re-enter before running"]);
    assert.deepEqual(sampleNotes(sample({ hiddenColumns: ["a", "b"], unrecordedCalls: ["x"] })), ["2 columns were hidden when saved", "1 API check not recorded (skipped when run)"]);
  });
  test("recorded API answers are counted, and listed by name with the ones not recorded", () => {
    assert.deepEqual(sampleNotes(sample({ recordedCalls: { erp: { ok: true } } })), ["1 API check answer recorded (erp)"]);
    assert.deepEqual(sampleNotes(sample({ recordedCalls: { b: {}, a: {} }, unrecordedCalls: ["c"] })), ["2 API check answers recorded (a, b)", "1 API check not recorded (skipped when run)"]);
    // a restricted reader gets none back: the note must not claim that nothing was recorded
    assert.deepEqual(sampleNotes(sample({ snapshotRestricted: true })), ["Row data is restricted to its creator"]);
  });
  test("the save body asks for recording only when the box is ticked", () => {
    assert.equal(saveBody({ name: " n ", runId: "r", key: "k", input: {}, steps: [] }, true).recordCalls, true);
    assert.equal(saveBody({ name: " n ", runId: "r", key: "k", input: {}, steps: [] }, false).recordCalls, false);
    assert.equal(saveBody({ name: " n ", runId: "r", key: "k", input: {}, steps: [] }, false).name, "n");
  });
  test("suite summary counts outcomes; a suite passes only when every sample passed", () => {
    const s = runSummary([result("pass"), result("pass"), result("fail"), result("stale")]);
    assert.deepEqual(s, { total: 4, pass: 2, fail: 1, other: 1, ok: false });
    assert.equal(runSummary([result("pass")]).ok, true);
    assert.equal(runSummary([]).ok, false);
  });
  test("outcome labels", () => {
    assert.equal(runOutcomeLabel("stale"), "Move no longer exists");
    assert.equal(runOutcomeLabel("restricted"), "Not run (restricted)");
    assert.equal(runOutcomeLabel("pass"), "Passed");
  });
});
