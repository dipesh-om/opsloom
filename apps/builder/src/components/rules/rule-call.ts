// Rule references outside the rule editor (pure: imported by the pickers and `node --test`). A consumer either calls a
// rule inside an expression (`{"rule": [key, {input: expr}, {version}?]}`: a sync filter, a check, a condition, a form's
// visible_if) or runs it directly (a calculated column, a rule transform). An expression cannot call a code rule
// (`code_rule_call`), and neither can a sync or transition transform, so those pickers leave code rules out.
import { printExpr } from "@wb/logic";
import type { RuleDTO } from "@wb/types";

export type RuleChoice = Pick<RuleDTO, "key" | "kind" | "archivedAt">;

/**
 * The rules a picker offers: archived rules only while one is the current choice, and no code rule where the consumer
 * cannot run one (`codeRules: false`), unless it is the current choice (kept so a stored reference stays visible; the
 * server refuses it on save).
 */
export function ruleChoices<R extends RuleChoice>(list: readonly R[], current: string, opts: { codeRules: boolean }): R[] {
  return list.filter((r) => r.key === current || (!r.archivedAt && (opts.codeRules || r.kind !== "code")));
}

/** Why the current rule can't be used here, or null. */
export function choiceProblem(rule: RuleChoice | undefined, opts: { codeRules: boolean }): string | null {
  if (rule && !opts.codeRules && rule.kind === "code") return `"${rule.key}" is a code rule, which can't be called here: pick a formula, decision table or term list rule.`;
  return null;
}

/** The version a reference runs, in words: `v3 (pinned)`, or the version in force. */
export function pinText(pin: number | null, inForce?: number | null): string {
  if (pin !== null) return `v${pin} (pinned)`;
  return inForce ? `the version in force (now v${inForce})` : "the version in force";
}

// ---- a rule call inside an expression -------------------------------------------------------------------------------

export interface RuleCall {
  key: string;
  /** Input name → the expression that gives its value (`{var: path}`, a literal, or any expression). */
  inputs: Record<string, unknown>;
  pin: number | null;
}

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The call when `expr` is exactly one rule call (what the "A rule" mode edits), else null. */
export function ruleCallOf(expr: unknown): RuleCall | null {
  if (!isPlain(expr)) return null;
  const keys = Object.keys(expr);
  if (keys.length !== 1 || keys[0] !== "rule") return null;
  const args = expr.rule;
  if (!Array.isArray(args) || args.length < 1 || args.length > 3 || typeof args[0] !== "string") return null;
  const inputs = args[1] ?? {};
  if (!isPlain(inputs)) return null;
  let pin: number | null = null;
  if (args[2] !== undefined && args[2] !== null) {
    if (!isPlain(args[2]) || Object.keys(args[2]).some((k) => k !== "version")) return null;
    const v = args[2].version;
    if (v !== undefined && !(typeof v === "number" && Number.isInteger(v) && v >= 1)) return null;
    pin = typeof v === "number" ? v : null;
  }
  return { key: args[0], inputs: { ...inputs }, pin };
}

/** The expression of a call; a call with no rule picked is no expression (null). */
export function ruleCallExpr(c: RuleCall): unknown {
  if (!c.key) return null;
  return { rule: [c.key, c.inputs, ...(c.pin !== null ? [{ version: c.pin }] : [])] };
}

/** Whether an expression calls a rule anywhere (an access condition may not). */
export function callsRule(expr: unknown): boolean {
  if (Array.isArray(expr)) return expr.some(callsRule);
  if (!isPlain(expr)) return false;
  return Object.entries(expr).some(([k, v]) => k === "rule" || callsRule(v));
}

export type CallInputKind = { kind: "unset" } | { kind: "path"; path: string } | { kind: "const"; value: unknown } | { kind: "expr" };

/** How an input expression of a call is edited: a path (`{var}`), a fixed value, or an expression kept as it is. */
export function callInputKind(v: unknown): CallInputKind {
  if (v === undefined) return { kind: "unset" };
  if (isPlain(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "var" && typeof v.var === "string" && v.var !== "") return { kind: "path", path: v.var };
    return { kind: "expr" };
  }
  if (Array.isArray(v)) return { kind: "expr" };
  return { kind: "const", value: v };
}

/**
 * A fixed value as typed: JSON when it parses to a number, boolean, null or text; anything else is the text itself. A
 * JSON object or list would be read as an operator or a list of expressions, so it stays text.
 */
export function constInput(text: string): unknown {
  try {
    const v: unknown = JSON.parse(text);
    return v === null || typeof v !== "object" ? v : text;
  } catch {
    return text;
  }
}

/** The text of a call to insert into a formula: `rule("fuel", {km: km})`, each input read from the same name. */
export function ruleCallSnippet(key: string, inputs: readonly string[], pin: number | null = null): string {
  return printExpr(ruleCallExpr({ key, pin, inputs: Object.fromEntries(inputs.map((n) => [n, { var: n }])) }));
}
