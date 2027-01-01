// "View as" (R19-R22): pure helpers. The subject lives in `?as=role:<key>` or `?as=user:<uuid>`; anything else is no subject.
import { ROLE_KEY_RE } from "@wb/types";
import type { AccessLevel, ColumnDTO, EffectiveAccess, ExplainResult, ViewAsSubject } from "@wb/types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parses `?as=`. Strict: exactly `role:<key>` or `user:<uuid>`; a list, a `|`, spaces or any other shape is null (no preview). */
export function parseSubject(v: string | string[] | null | undefined): ViewAsSubject | null {
  if (typeof v !== "string") return null;
  if (v.startsWith("role:")) {
    const key = v.slice(5);
    return ROLE_KEY_RE.test(key) ? { roleKey: key } : null;
  }
  if (v.startsWith("user:")) {
    const id = v.slice(5);
    return UUID.test(id) ? { userId: id } : null;
  }
  return null;
}

/** The `?as=` / `viewAs=` value of a subject. */
export function subjectParam(s: ViewAsSubject): string {
  return "roleKey" in s ? `role:${s.roleKey}` : `user:${s.userId}`;
}

/** Plain-text name of the subject (`nameOf` maps a user id to a name, when known). */
export function formatSubject(s: ViewAsSubject, nameOf?: (userId: string) => string | undefined): string {
  return "roleKey" in s ? `role ${s.roleKey}` : (nameOf?.(s.userId) ?? `member ${s.userId}`);
}

/**
 * The level of a column: its own `key` entry, else its `id` entry. Own properties only (a column called `constructor`
 * must not read Object.prototype) and only `read` / `edit` count; anything else is hidden (fail closed).
 */
export function columnLevel(access: EffectiveAccess, c: Pick<ColumnDTO, "key" | "id">): AccessLevel {
  for (const k of [c.key, c.id]) {
    if (!Object.hasOwn(access.columns, k)) continue;
    const v: unknown = access.columns[k];
    return v === "read" || v === "edit" ? v : "hidden";
  }
  return "hidden";
}

/**
 * The columns the subject sees, hidden ones removed. `readOnly` for read. A column the access does not list is
 * hidden (fail closed: never show what the server did not grant).
 */
export function viewAsColumns(columns: ColumnDTO[], access: EffectiveAccess): (ColumnDTO & { readOnly: boolean })[] {
  const out: (ColumnDTO & { readOnly: boolean })[] = [];
  for (const c of columns) {
    const level = columnLevel(access, c);
    if (level !== "hidden") out.push({ ...c, readOnly: level !== "edit" });
  }
  return out;
}

/** The explanation the server gave for an action, column or transition; null when it gave none. */
export function why(result: ExplainResult, subject: "action" | "column" | "transition", key: string): string | null {
  return result.reasons.find((r) => r.subject === subject && r.key === key)?.because ?? null;
}

/**
 * The status actions of one workflow: those the subject holds are enabled. `known` (the workflow's other transition
 * keys, when the caller has them) are listed disabled. Display only; nothing here runs a transition.
 */
export function previewActions(access: EffectiveAccess, workflowId: string, known: string[] = []): { key: string; enabled: boolean }[] {
  const granted = (Object.hasOwn(access.transitions, workflowId) ? access.transitions[workflowId] ?? [] : []).map((t) => t.key);
  const rest = known.filter((k) => !granted.includes(k));
  return [...granted.map((key) => ({ key, enabled: true })), ...rest.map((key) => ({ key, enabled: false }))];
}

/**
 * Transition keys to list (disabled) for a workflow besides the ones granted. OPEN INTERFACE QUESTION: explain reasons
 * carry no workflow id, so they can be attributed to a workflow only when exactly one is bound; otherwise none.
 */
export function knownTransitions(result: ExplainResult, boundWorkflows: number): string[] {
  return boundWorkflows === 1 ? result.reasons.filter((r) => r.subject === "transition").map((r) => r.key) : [];
}

/**
 * Whether a transition would be allowed. Only a granted key (one of the workflow's own) can be allowed; the row-level
 * explanation can then only take that away (e.g. a failed condition). With several workflows bound, reasons (which
 * carry no workflow id) may belong to another workflow's same-named transition, so the grant alone decides.
 */
export function transitionAllowed(result: ExplainResult, key: string, granted: boolean, boundWorkflows = 1): boolean {
  if (!granted) return false;
  if (boundWorkflows !== 1) return true;
  return result.reasons.find((r) => r.subject === "transition" && r.key === key)?.allowed ?? true;
}

/** The explanation for a transition; null when several workflows are bound (a reason could belong to another one's same-named key). */
export function transitionWhy(result: ExplainResult, key: string, boundWorkflows: number): string | null {
  return boundWorkflows === 1 ? why(result, "transition", key) : null;
}

/** The subject's actions: every reason about an action, plus granted actions the server gave no reason for. */
export function actionRows(result: ExplainResult): { key: string; allowed: boolean }[] {
  const rows = result.reasons.filter((r) => r.subject === "action").map((r) => ({ key: r.key, allowed: r.allowed }));
  for (const a of result.access.actions) if (!rows.some((r) => r.key === a)) rows.push({ key: a, allowed: true });
  return rows;
}
