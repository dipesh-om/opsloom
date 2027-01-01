// Browser-side preview of a transition's named checks (spec §2.8.1: UX only, the server always re-runs them).
import { passes } from "@wb/forms/logic";
import type { Binding, CheckFailure, FunctionRef, NamedCheck, RunFunctionResult } from "@wb/types";

/** The function run route lives under the workspace (Q5, 2026-09-29): the old `/v1/functions/run` answers 404. */
export const functionRunPath = (wsId: string) => `/v1/workspaces/${wsId}/functions/run`;

export type CheckSample = { row: object; run: object; input: object; actor: object; calls: object };

const SAMPLE_ROOTS = ["row", "run", "input", "actor", "calls"] as const;

/** The sample text of the test panel → the evaluation root; roots left out default to `{}`. */
export function parseSample(text: string): { ok: true; value: CheckSample } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "The sample is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, error: "The sample must be a JSON object" };
  const value = { row: {}, run: {}, input: {}, actor: {}, calls: {} } as CheckSample;
  for (const root of SAMPLE_ROOTS) {
    const part = (parsed as Record<string, unknown>)[root];
    if (part === undefined) continue;
    if (typeof part !== "object" || part === null || Array.isArray(part)) return { ok: false, error: `"${root}" must be an object` };
    value[root] = part;
  }
  return { ok: true, value };
}

/**
 * The failures of the rule checks for `sample`, all together and in declaration order. A rule passes when it is truthy.
 * Function checks are not evaluated here: they preview through `POST /v1/workspaces/:ws/functions/run` (see `functionCheckFailure`).
 */
export function previewChecks(checks: NamedCheck[], sample: CheckSample): CheckFailure[] {
  const out: CheckFailure[] = [];
  for (const c of checks) {
    if (c.rule === undefined) continue;
    let ok: boolean;
    try {
      ok = passes(c.rule, sample);
    } catch {
      ok = false;
    }
    if (!ok) out.push({ key: c.key, message: c.message, severity: c.severity });
  }
  return out;
}

/**
 * A function check's outcome from its run: the function returns `{ok, message?, severity?}`; a function error is a
 * blocking failure "Check "<label>" could not run: <message>" (as the engine treats it).
 */
export function functionCheckFailure(check: NamedCheck, result: RunFunctionResult): CheckFailure | null {
  if (!result.ok) return { key: check.key, message: `Check "${check.label}" could not run: ${result.error?.message ?? "unknown error"}`, severity: "block" };
  const out = result.output as { ok?: unknown; message?: unknown; severity?: unknown } | null | undefined;
  if (typeof out !== "object" || out === null || typeof out.ok !== "boolean") {
    return { key: check.key, message: `Check "${check.label}" returned an unexpected result`, severity: "block" };
  }
  if (out.ok) return null;
  return {
    key: check.key,
    message: typeof out.message === "string" && out.message ? out.message : check.message,
    severity: out.severity === "warn" ? "warn" : out.severity === "block" ? "block" : check.severity,
  };
}

/**
 * `fixtures` for `POST /v1/workspaces/:ws/functions/run`: the run endpoint has no engine environment, so each `row`, `run`, `actor`
 * and `calls` binding gets the sample's matching root, and a `form` binding the sample's input. Other kinds
 * (`lookup`, `query`, `schema`) resolve on the server as the caller.
 */
export function fixturesFor(bindings: Pick<Binding, "name" | "kind">[], sample: CheckSample): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const b of bindings) {
    if (b.kind === "row" || b.kind === "run" || b.kind === "actor" || b.kind === "calls") out[b.name] = sample[b.kind];
    else if (b.kind === "form") out[b.name] = sample.input;
  }
  return out;
}

export type CheckDraft = {
  key: string;
  label: string;
  message: string;
  severity: "block" | "warn";
  rule?: unknown;
  function?: FunctionRef;
};

const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;

/** A draft check → a `NamedCheck` (exactly one of rule and function), or per-field messages. */
export function checkFrom(d: CheckDraft): { ok: true; value: NamedCheck } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (!KEY_RE.test(d.key)) errors.key = "Use lowercase letters, digits and underscores, starting with a letter";
  if (!d.label.trim()) errors.label = "Enter a label";
  if (!d.message.trim()) errors.message = "Enter the message people see when it fails";
  const hasRule = d.rule !== undefined && d.rule !== null;
  const hasFunction = d.function !== undefined;
  if (!hasRule && !hasFunction) errors.rule = "Add a rule or pick a function";
  else if (hasRule && hasFunction) errors.rule = "Use a rule or a function, not both";
  else if (hasFunction && d.function!.functionId === "") errors.function = "Pick a function";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const value: NamedCheck = { key: d.key, label: d.label, message: d.message, severity: d.severity };
  if (hasRule) value.rule = d.rule as NamedCheck["rule"];
  else value.function = d.function;
  return { ok: true, value };
}

/** The whole list: every check valid and keys unique. Errors are by position. */
export function checksFrom(drafts: CheckDraft[]): { ok: true; value: NamedCheck[] } | { ok: false; errors: Record<number, Record<string, string>> } {
  const errors: Record<number, Record<string, string>> = {};
  const value: NamedCheck[] = [];
  drafts.forEach((d, n) => {
    const r = checkFrom(d);
    if (r.ok) value.push(r.value);
    else errors[n] = r.errors;
    if (drafts.some((o, m) => m !== n && o.key === d.key)) errors[n] = { ...errors[n], key: "Another check has this key" };
  });
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}
