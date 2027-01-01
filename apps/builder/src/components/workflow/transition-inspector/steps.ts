// The transition editor's five guided steps and what each holds. The stored pipeline is unchanged: a step only groups
// the editors that used to be tabs (`TAB_STEP` keeps problem links and tab requests, which name the old tabs, working).
import type { PipelineStepResult, TransitionDTO } from "@wb/types";

export const STEPS = ["Who", "What they fill", "What must be true", "What changes", "After"] as const;
export type StepName = (typeof STEPS)[number];

/** The old tab names, in order. */
export const TRANSITION_TABS = ["Access", "Form", "Checks", "API checks", "Transforms", "In-commit effects", "After"] as const;
export type TabName = (typeof TRANSITION_TABS)[number];

export const TAB_STEP: Record<TabName, StepName> = {
  Access: "Who",
  Form: "What they fill",
  Checks: "What must be true",
  "API checks": "What must be true",
  Transforms: "What changes",
  "In-commit effects": "What changes",
  After: "After",
};

/** The step a tab (or step) name belongs to, or null for a name that is neither. */
export function stepOf(name: string): StepName | null {
  if ((STEPS as readonly string[]).includes(name)) return name as StepName;
  return (TAB_STEP as Record<string, StepName>)[name] ?? null;
}

/** Steps a system-only transition runs without (the server refuses `system_only_shape` otherwise): only the form and API checks and transforms go, so a step is off when every tab in it is. */
export const SYSTEM_ONLY_OFF_TABS: readonly TabName[] = ["Form", "API checks", "Transforms"];

export function stepOff(step: StepName, systemOnly: boolean): boolean {
  if (!systemOnly) return false;
  const tabs = TRANSITION_TABS.filter((t) => TAB_STEP[t] === step);
  return tabs.every((t) => SYSTEM_ONLY_OFF_TABS.includes(t));
}

/** How many things each step holds right now (a form or input fields, checks, changes, after-emitters, roles). */
export function stepCounts(t: TransitionDTO, afterEmitters: number, inputFields: number): Record<StepName, number> {
  return {
    Who: t.allowedRoles.length,
    "What they fill": t.formId ? 1 : inputFields,
    "What must be true": t.checks.length + t.preCalls.length,
    "What changes": t.transforms.length + t.commitEffects.length,
    After: afterEmitters,
  };
}

/** One sentence for the Who step: who may fire it and under what extra rules. `roleNames` maps role keys to names. */
export function whoSummary(t: Pick<TransitionDTO, "allowedRoles" | "condition" | "requireAssignee" | "fourEyes" | "escalateAfterHours" | "systemOnly">, roleNames: Record<string, string> = {}): string {
  if (t.systemOnly) return "Only the system fires this (another workflow's effect, a timer or an automatic step).";
  const roles = t.allowedRoles.map((k) => roleNames[k] ?? k);
  const who = roles.length === 0 ? "Anyone who can edit the record" : `People with the role ${roles.length === 1 ? roles[0] : roles.slice(0, -1).join(", ") + " or " + roles[roles.length - 1]}`;
  const extra = [t.condition ? "when its condition holds" : "", t.requireAssignee ? "only the assignee" : "", t.fourEyes ? "never the person who did another action" : "", t.escalateAfterHours !== null ? `escalates after ${t.escalateAfterHours} h` : ""].filter(Boolean);
  return `${who} can fire it${extra.length ? `: ${extra.join(", ")}` : ""}.`;
}

/** How many fields an input schema declares (0 for none). */
export function inputFieldCount(schema: { properties?: Record<string, unknown> } | null | undefined): number {
  return Object.keys(schema?.properties ?? {}).length;
}

/** The step each pipeline stage of a dry run belongs to; timers belong to none. */
export const STAGE_STEP: Partial<Record<PipelineStepResult["stage"], StepName>> = {
  access: "Who",
  input: "What they fill",
  checks: "What must be true",
  pre_calls: "What must be true",
  transforms: "What changes",
  commit: "What changes",
  post_actions: "After",
};

export type StepVerdict = { status: "passed" | "failed" | "warned" | "not_applied"; label: "Passed" | "Failed" | "Warning" | "Not applied"; message: string | null };

const RANK: Record<StepVerdict["status"], number> = { not_applied: 0, passed: 1, warned: 2, failed: 3 };
const LABEL: Record<StepVerdict["status"], StepVerdict["label"]> = { not_applied: "Not applied", passed: "Passed", warned: "Warning", failed: "Failed" };

/**
 * What a dry run said about each step it reached: the worst of its stages' results (a skipped or queued result was not applied)
 * and the first message of that worst result. A step the run did not reach has no entry.
 */
export function stepVerdicts(results: readonly PipelineStepResult[]): Partial<Record<StepName, StepVerdict>> {
  const out: Partial<Record<StepName, StepVerdict & { line: string | null }>> = {};
  for (const r of results) {
    const step = STAGE_STEP[r.stage];
    if (!step) continue;
    const status: StepVerdict["status"] = r.status === "failed" ? "failed" : r.status === "warned" ? "warned" : r.status === "passed" ? "passed" : "not_applied";
    const line = r.status === "failed" || r.status === "warned" ? [r.key, r.message].filter((x): x is string => !!x).join(": ") || null : null;
    const cur = out[step];
    if (!cur || RANK[status] > RANK[cur.status]) out[step] = { status, label: LABEL[status], message: line, line };
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { status: v.status, label: v.label, message: v.message }]));
}
