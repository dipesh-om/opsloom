// Saved samples in the Test panel (SP2-02): the expected outcome taken from a dry run, name check, notes and suite summary.
import type { PipelineStepResult, WorkflowSample, WorkflowSampleExpected, WorkflowSampleFromDryRun, WorkflowSampleRunResult } from "@wb/types";
import { WORKFLOW_SAMPLE_NAME_MAX } from "@wb/types";
import { groupSteps } from "./dry-run.ts";

/** Stages a dry run really judges; effects, after-the-move and timers are only planned, so a sample never expects them. */
const JUDGED = ["access", "input", "checks", "pre_calls", "transforms"] as const;

/** What to expect next time: would it commit (no failed step), and the status each judged stage ended in. */
export function expectedFromSteps(steps: readonly PipelineStepResult[]): WorkflowSampleExpected {
  const stages: NonNullable<WorkflowSampleExpected["stages"]> = {};
  for (const g of groupSteps(steps)) if ((JUDGED as readonly string[]).includes(g.stage) && g.status !== "skipped") stages[g.stage] = g.status;
  return { committed: !steps.some((s) => s.status === "failed"), stages };
}

/** What the panel just dry-ran: the inputs of the result on screen, which "Save as sample" stores. */
export type SampleSource = { runId: string; key: string; input: Record<string, unknown>; steps: PipelineStepResult[] };

/** The `from-dry-run` body; `recordCalls` is what the "record API answers" box says (the server records the answers of the move's API checks, never ones that read a column the saver cannot see). */
export function saveBody(source: SampleSource & { name: string }, recordCalls: boolean): WorkflowSampleFromDryRun {
  return { name: source.name.trim(), runId: source.runId, transitionKey: source.key, input: source.input, expected: expectedFromSteps(source.steps), recordCalls };
}

export function nameProblem(name: string): string | null {
  const n = name.trim();
  if (n === "") return "Give the sample a name";
  return n.length > WORKFLOW_SAMPLE_NAME_MAX ? `Use ${WORKFLOW_SAMPLE_NAME_MAX} characters or fewer` : null;
}

export function sampleNotes(s: WorkflowSample): string[] {
  const notes: string[] = [];
  if (s.snapshotRestricted) notes.push("Row data is restricted to its creator");
  if (s.maskedInputKeys.length > 0) notes.push(`${s.maskedInputKeys.length} input ${s.maskedInputKeys.length === 1 ? "value is" : "values are"} masked (•••): re-enter before running`);
  if (s.hiddenColumns.length > 0) notes.push(`${s.hiddenColumns.length} ${s.hiddenColumns.length === 1 ? "column was" : "columns were"} hidden when saved`);
  const recorded = Object.keys(s.recordedCalls).sort();
  if (recorded.length > 0) notes.push(`${recorded.length} API check ${recorded.length === 1 ? "answer" : "answers"} recorded (${recorded.join(", ")})`);
  if (s.unrecordedCalls.length > 0) notes.push(`${s.unrecordedCalls.length} API ${s.unrecordedCalls.length === 1 ? "check" : "checks"} not recorded (skipped when run)`);
  return notes;
}

export function runSummary(results: readonly WorkflowSampleRunResult[]) {
  const pass = results.filter((r) => r.outcome === "pass").length;
  const fail = results.filter((r) => r.outcome === "fail").length;
  return { total: results.length, pass, fail, other: results.length - pass - fail, ok: results.length > 0 && pass === results.length };
}

const LABEL: Record<WorkflowSampleRunResult["outcome"], string> = {
  pass: "Passed",
  fail: "Failed",
  stale: "Move no longer exists",
  restricted: "Not run (restricted)",
  skipped: "Not run (time budget)",
};
export const runOutcomeLabel = (o: WorkflowSampleRunResult["outcome"]): string => LABEL[o];
