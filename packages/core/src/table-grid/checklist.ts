import { PlatformHttpError, type CheckFailure, type PipelineStage, type TransitionResult } from "@wb/types";

// The take-action checklist (spec §3.3, G-4): one item per pipeline step of a dry run, or per failure of a 4xx.

export type ChecklistItem = {
  /** `other` is an error that belongs to no stage of the pipeline */
  stage: PipelineStage | "other";
  key?: string;
  /** the stage in plain words */
  label: string;
  /** false when there is no key, or the key is a bare id that means nothing to a person */
  showKey: boolean;
  status: "passed" | "failed" | "warned" | "skipped" | "queued";
  message?: string;
};

const STAGE_ORDER: ChecklistItem["stage"][] = ["access", "input", "checks", "pre_calls", "transforms", "commit", "post_actions", "timers"];

const STAGE_LABEL: Record<PipelineStage, string> = {
  access: "You're allowed to do this",
  input: "The form is complete",
  checks: "Rules",
  pre_calls: "Checks with other systems",
  transforms: "Values worked out",
  commit: "Saved",
  post_actions: "Sent afterwards",
  timers: "Reminders",
};

/** A key is worth showing to a person unless it is a bare id. */
export const keyShown = (key: string | undefined): key is string => !!key && !BARE_ID.test(key);

const BARE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The engine's own wording for a step that was not run in a preview, said the way a person would. */
export function plainMessage(message: string | undefined): string | undefined {
  return message === "dry run" ? "not done yet, this is a preview" : message;
}

function item(stage: ChecklistItem["stage"], status: ChecklistItem["status"], key?: string, message?: string, label?: string): ChecklistItem {
  return { stage, ...(key ? { key } : {}), label: label ?? (stage === "other" ? OTHER_LABEL : STAGE_LABEL[stage]), showKey: keyShown(key), status, ...(message ? { message } : {}) };
}

const OTHER_LABEL = "This could not be done";
/** The input line when the failure is a value that does not fit the transition's input schema: there may be no form on screen. */
const DETAILS_LABEL = "The details are filled in";

/** The codes the access stage throws (`AccessService.transitionAccess`, `workflow-access.service.ts`): the only errors that are about whether this person may do this. */
const ACCESS_CODES: ReadonlySet<string> = new Set(["not_found", "row_scope", "transition_role", "transition_condition", "transition_hub_scope", "not_assignee", "four_eyes", "cannot_start"]);

/** `type_mismatch` details are `{ boundary, issues: [{ path, message }] }`; name the property in plain words (a bare "Required" says nothing). */
export function mismatchMessage(details: unknown, fallback: string): string {
  const issues = (details as { issues?: unknown } | undefined)?.issues;
  const lines = (Array.isArray(issues) ? issues : []).flatMap((i: { path?: unknown; message?: unknown }) => {
    const path = typeof i?.path === "string" ? i.path : "";
    const message = typeof i?.message === "string" ? i.message : "";
    if (!path) return message ? [message] : [];
    return [message === "Required" ? `${path} is required` : `${path}: ${message}`];
  });
  return lines.length > 0 ? lines.join("; ") : fallback;
}

/** Stable sort by pipeline stage. */
function inStageOrder(items: ChecklistItem[]): ChecklistItem[] {
  return items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => STAGE_ORDER.indexOf(a.it.stage) - STAGE_ORDER.indexOf(b.it.stage) || a.i - b.i)
    .map((x) => x.it);
}

const failuresOf = (details: unknown, field: "failures" | "warnings"): CheckFailure[] => {
  const list = (details as Record<string, unknown> | undefined)?.[field];
  return Array.isArray(list) ? (list as CheckFailure[]) : [];
};

export function checklistFrom(x: TransitionResult | PlatformHttpError): ChecklistItem[] {
  if (!(x instanceof PlatformHttpError)) return inStageOrder(x.steps.map((s) => item(s.stage, s.status, s.key, s.message)));
  switch (x.code) {
    case "checks_failed":
      return failuresOf(x.details, "failures").map((f) => item("checks", f.severity === "block" ? "failed" : "warned", f.key, f.message));
    case "warnings_unconfirmed":
      return failuresOf(x.details, "warnings").map((f) => item("checks", "warned", f.key, f.message));
    case "precheck_failed": {
      const d = (x.details ?? {}) as { key?: string; message?: string };
      return [item("pre_calls", "failed", d.key, d.message ?? x.message)];
    }
    case "invalid_form":
      return [item("input", "failed", undefined, x.message)];
    case "type_mismatch":
      return [item("input", "failed", undefined, mismatchMessage(x.details, x.message), DETAILS_LABEL)];
    default:
      return ACCESS_CODES.has(x.code) ? [item("access", "failed", undefined, x.message)] : [item("other", "failed", undefined, x.message)];
  }
}

export const isBlocked = (items: readonly ChecklistItem[]) => items.some((i) => i.status === "failed");
export const warningsOf = (items: readonly ChecklistItem[]) => items.filter((i) => i.status === "warned");
