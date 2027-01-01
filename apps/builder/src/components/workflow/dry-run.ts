// The Test panel's pure parts (SP2-01): the typed input, the steps of a dry run grouped by stage, and the one-line outcome.
import type { PipelineStepResult } from "@wb/types";

export const STAGE_ORDER = ["access", "input", "checks", "pre_calls", "transforms", "commit", "post_actions", "timers"] as const;
export const STAGE_LABEL: Record<(typeof STAGE_ORDER)[number], string> = {
  access: "Access",
  input: "Input",
  checks: "Checks",
  pre_calls: "API checks",
  transforms: "Transforms",
  commit: "Effects",
  post_actions: "After the move",
  timers: "Timers",
};

type Status = PipelineStepResult["status"];
const SEVERITY: Status[] = ["passed", "skipped", "queued", "warned", "failed"];

export function parseDryRunInput(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (text.trim() === "") return { ok: true, value: {} };
  try {
    const v: unknown = JSON.parse(text);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "The input must be a JSON object, like {\"amount\": 5}" };
    return { ok: true, value: v as Record<string, unknown> };
  } catch {
    return { ok: false, error: "The input isn't valid JSON" };
  }
}

export type StageGroup = { stage: PipelineStepResult["stage"]; status: Status; steps: PipelineStepResult[] };

/** Steps by stage in pipeline order; a stage's status is its worst step. */
export function groupSteps(steps: readonly PipelineStepResult[]): StageGroup[] {
  return STAGE_ORDER.flatMap((stage) => {
    const own = steps.filter((s) => s.stage === stage);
    if (own.length === 0) return [];
    const status = own.reduce<Status>((w, s) => (SEVERITY.indexOf(s.status) > SEVERITY.indexOf(w) ? s.status : w), "passed");
    return [{ stage, status, steps: own }];
  });
}

/** `key: message` of a step that has something to say; empty otherwise. */
export function stepLine(s: PipelineStepResult): string {
  const text = [s.key, s.message].filter((x): x is string => !!x);
  return s.status === "passed" && !s.message ? "" : text.join(": ");
}

export type DryRunOutcome = { kind: "ok" } | { kind: "empty" } | { kind: "blocked"; stage: PipelineStepResult["stage"]; key: string | null; message: string | null };

export function dryRunOutcome(steps: readonly PipelineStepResult[]): DryRunOutcome {
  if (steps.length === 0) return { kind: "empty" };
  const f = steps.find((s) => s.status === "failed");
  return f ? { kind: "blocked", stage: f.stage, key: f.key ?? null, message: f.message ?? null } : { kind: "ok" };
}
