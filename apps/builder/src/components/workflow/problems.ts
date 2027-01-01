// Validation report problems, grouped and worded for the panel.
import type { Problem, TypeIssue } from "@wb/types";

/** Problems by severity, each in the server's order. */
export function groupProblems(problems: Problem[]): { errors: Problem[]; warnings: Problem[] } {
  return { errors: problems.filter((p) => p.level === "error"), warnings: problems.filter((p) => p.level === "warning") };
}

const TYPE_CODES = new Set(["type_mismatch", "mapping_type"]);

/** `transitions.submit.mappings` → `transition:submit`; `emitters.e1.payloadMapping` → `emitter:e1`. */
function boundaryOf(path: string | undefined): string | undefined {
  const m = /^(transition|emitter)s\.([^.]+)/.exec(path ?? "");
  return m ? `${m[1]}:${m[2]}` : undefined;
}

const at = (path: string) => (path === "" || path.startsWith("$") ? path || "$" : `$.${path}`);

/**
 * One line for the panel. A type problem reads `Type error · <boundary> · <path>: expected <expected>`. The report's
 * `Problem` has no structured type details, so the boundary comes from its path and the rest from its message
 * (`<boundary>.<path>: Expected <type>, got <type>`); if a server sends `details: {boundary, issues}` those win.
 */
export function describeProblem(p: Problem): string {
  if (!TYPE_CODES.has(p.code)) return p.message;
  const details = (p as Problem & { details?: { boundary?: string; issues?: TypeIssue[] } }).details;
  const issue = details?.issues?.[0];
  if (details?.boundary && issue) return `Type error · ${details.boundary} · ${at(issue.path)}: expected ${issue.expected}`;
  const boundary = boundaryOf(p.path) ?? "mapping";
  const m = /^(.*?): Expected (.+?)(?:, got .*)?$/s.exec(p.message);
  if (!m) {
    // No "Expected": show the message without repeating the boundary, keeping an issue path if it has one.
    const rest = p.message.startsWith(`${boundary}.`) || p.message.startsWith(`${boundary}: `) ? p.message.slice(boundary.length + 1).trimStart() : p.message;
    const withPath = /^([^\s:]+): (.+)$/s.exec(rest);
    return `Type error · ${boundary} · ${withPath ? `${at(withPath[1])}: ${withPath[2]}` : rest}`;
  }
  const own = m[1].startsWith(`${boundary}.`) ? m[1].slice(boundary.length + 1) : m[1] === boundary ? "" : m[1];
  return `Type error · ${boundary} · ${at(own)}: expected ${m[2]}`;
}

/** The state or transition a problem's path points into (`transitions.go.checks.c`, `states.island`), by key; null for the rest. */
export function problemTarget(path: string | undefined): { kind: "state" | "transition"; key: string } | null {
  const m = /^(state|transition)s\.([^.]+)/.exec(path ?? "");
  return m ? { kind: m[1] as "state" | "transition", key: m[2] } : null;
}

const TAB_OF_SEGMENT: Record<string, string> = {
  allowedRoles: "Access",
  escalationRoles: "Access",
  condition: "Access",
  requireAssignee: "Access",
  fourEyes: "Access",
  escalateAfterHours: "Access",
  systemOnly: "Access",
  formId: "Form",
  inputSchema: "Form",
  mappings: "Form",
  checks: "Checks",
  onPrecheckFailure: "Checks",
  preCalls: "API checks",
  transforms: "Transforms",
  commitEffects: "In-commit effects",
};

/** The transition inspector tab a problem's path belongs to (`transitions.go.checks.c` → "Checks"), or null when it names no tab (the transition itself, a state, an emitter). */
export function problemTab(path: string | undefined): string | null {
  const m = /^transitions\.[^.]+\.([^.]+)/.exec(path ?? "");
  return (m && TAB_OF_SEGMENT[m[1]]) || null;
}

/** Per tab, how bad the worst problem under it is, for the inspector's tab dots; only tabs of this transition appear. `emitters` (the graph's) lets a problem at `emitters.<id>…` count against the After tab of the transition that emitter belongs to. */
export function tabSeverity(problems: Problem[], transitionKey: string, emitters: readonly { id: string; transitionKey?: string | null; emitOn?: string; target?: string }[] = []): Record<string, "error" | "warning"> {
  const afterIds = new Set(emitters.filter((e) => e.transitionKey === transitionKey && (e.emitOn ?? "transition") === "transition" && (e.target ?? "connector") === "connector").map((e) => e.id));
  const out: Record<string, "error" | "warning"> = {};
  for (const p of problems) {
    const emitter = /^emitters\.([^.]+)/.exec(p.path ?? "")?.[1];
    const tab = emitter ? (afterIds.has(emitter) ? "After" : null) : p.path?.startsWith("transitions.") && problemTarget(p.path)?.key === transitionKey ? problemTab(p.path) : null;
    if (tab && out[tab] !== "error") out[tab] = p.level === "error" ? "error" : "warning";
  }
  return out;
}

/** Where a problem link goes: the state or transition to select and, for a transition, the inspector tab to open. */
export type GotoPlan = { target: { kind: "state" | "transition"; key: string }; tab: string | null };

/**
 * `transitions.go.checks.c` → the transition `go`, tab "Checks"; `states.island` → the state; `emitters.<id>` → the
 * transition the emitter belongs to, tab "After" (a state-bound emitter has no transition, so it goes to its state).
 */
export function gotoPlan(path: string | undefined, emitters: readonly { id: string; transitionKey?: string | null; stateKey?: string | null }[] = []): GotoPlan | null {
  const direct = problemTarget(path);
  if (direct) return { target: direct, tab: direct.kind === "transition" ? problemTab(path) : null };
  const id = /^emitters\.([^.]+)/.exec(path ?? "")?.[1];
  const e = id ? emitters.find((x) => x.id === id) : undefined;
  if (e?.transitionKey) return { target: { kind: "transition", key: e.transitionKey }, tab: "After" };
  if (e?.stateKey) return { target: { kind: "state", key: e.stateKey }, tab: null };
  return null;
}
