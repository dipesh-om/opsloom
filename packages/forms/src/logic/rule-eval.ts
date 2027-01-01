// Rules in form logic (Track R Task 57): an expression that uses `rule`, `param` or an operator of the new evaluator runs
// through @wb/logic in legacy mode; every other expression keeps the forms evaluator, so no stored form changes its answer.
// Pure: the rules come in as a RuleSource and the date as a string. Nothing here quotes a value in a message.
import { evaluate, LOGIC_OPERATORS_V2 } from "@wb/logic/eval";
import type { EvalOptions } from "@wb/logic/eval";

// The evaluator-only entry has no rule types; derive them (a type import of the full @wb/logic would pull quickjs into a client bundle).
export type RuleSource = NonNullable<EvalOptions["rules"]>;
type RuleVersionLike = NonNullable<ReturnType<RuleSource["resolve"]>>;
import { evalLogic, LOGIC_OPERATORS, truthy } from "./logic.ts";

/** The optional rule input of `validateForm`: the rules a `{rule: [...]}` call can reach, and the date they are read as of. */
export interface FormRuleOptions {
  rules?: RuleSource;
  /** `YYYY-MM-DD`: the day the rules' versions are picked for (default: the evaluator's own default). */
  asOf?: string;
  /**
   * Browser mode: no rules are supplied and the server decides. An expression that calls a rule or reads a `param` is then
   * unknown instead of failing: its value is null, and `passes` answers the caller's fallback (visible / not read-only).
   */
  lenient?: boolean;
}

const OLD: ReadonlySet<string> = new Set(LOGIC_OPERATORS);
const V2: ReadonlySet<string> = new Set(LOGIC_OPERATORS_V2);

/** True when `expr` uses `rule`, `param` or a new-evaluator operator the forms evaluator lacks. An operator unknown to both stays on the old path. */
export function usesNewOps(expr: unknown): boolean {
  const walk = (e: unknown): boolean => {
    if (Array.isArray(e)) return e.some(walk);
    if (e === null || typeof e !== "object") return false;
    const keys = Object.keys(e);
    if (keys.length !== 1) return false; // a literal object
    const op = keys[0]!;
    if (op === "rule" || op === "param" || (!OLD.has(op) && V2.has(op))) return true;
    const args = (e as Record<string, unknown>)[op];
    // The forms evaluator returns a `var` default raw: nothing in it is evaluated.
    if (op === "var") return Array.isArray(args) ? walk(args[0]) : walk(args);
    return walk(args);
  };
  return walk(expr);
}

/** True when `expr` calls a rule or reads a `param`: what cannot be evaluated without the rules of the server. */
export function needsRules(expr: unknown): boolean {
  const walk = (e: unknown): boolean => {
    if (Array.isArray(e)) return e.some(walk);
    if (e === null || typeof e !== "object") return false;
    const keys = Object.keys(e);
    if (keys.length !== 1) return false;
    const op = keys[0]!;
    if (op === "rule" || op === "param") return true;
    const args = (e as Record<string, unknown>)[op];
    if (op === "var") return Array.isArray(args) ? walk(args[0]) : walk(args);
    return walk(args);
  };
  return walk(expr);
}

/**
 * Operators of an expression that use the new dialect, unknown to both evaluators. In a `rule` call the second item is a map of
 * inputs (its keys are input names, not operators), so only its values are walked; the third (options) is not walked.
 */
export function unknownLogicOpsWithRules(expr: unknown): string[] {
  const out = new Set<string>();
  const known = (op: string): boolean => op === "rule" || op === "param" || V2.has(op) || OLD.has(op);
  const walk = (e: unknown): void => {
    if (Array.isArray(e)) return e.forEach(walk);
    if (e === null || typeof e !== "object") return;
    const keys = Object.keys(e);
    if (keys.length !== 1) return;
    const op = keys[0]!;
    if (!known(op)) out.add(op);
    const args = (e as Record<string, unknown>)[op];
    if (op === "rule" && Array.isArray(args)) {
      args.forEach((a, i) => {
        if (i === 1 && a !== null && typeof a === "object" && !Array.isArray(a)) Object.values(a).forEach(walk);
        else if (i !== 2) walk(a);
      });
      return;
    }
    walk(args);
  };
  walk(expr);
  return [...out];
}

/** What validateForm evaluates conditions and computed expressions with. */
export interface FormEval {
  /** The expression's value (old evaluator for an old expression; the new one, with the rules, for a new one; a failed rule gives null). */
  value(expr: unknown, scope: unknown): unknown;
  /** JSONLogic truthiness of `value`; a missing expression passes. `whenUnknown` is the answer for an unknown (lenient) expression. */
  passes(expr: unknown, scope: unknown, whenUnknown?: boolean): boolean;
  /** True once any expression failed to run (an unknown or out-of-force rule, a bad input, a budget). The caller fails closed. */
  readonly failed: boolean;
}

export function makeFormEval(opts: FormRuleOptions = {}): FormEval {
  let failed = false;
  const unknown = (expr: unknown): boolean => opts.lenient === true && !opts.rules && needsRules(expr);
  const value = (expr: unknown, scope: unknown): unknown => {
    if (!usesNewOps(expr)) return evalLogic(expr, scope);
    if (unknown(expr)) return null;
    try {
      const r = evaluate(expr, scope, { mode: "legacy", ...(opts.rules ? { rules: opts.rules } : {}), ...(opts.asOf ? { asOf: opts.asOf } : {}) });
      if (r.errors.length > 0) {
        failed = true;
        return null;
      }
      return r.value;
    } catch {
      failed = true;
      return null;
    }
  };
  return {
    value,
    passes: (expr, scope, whenUnknown = true) => (expr === null || expr === undefined ? true : unknown(expr) ? whenUnknown : truthy(value(expr, scope))),
    get failed() {
      return failed;
    },
  };
}

/** The rule versions a published form version carries (`FormVersionDTO.rules`): what the browser can evaluate a rule call with. */
export type CarriedRules = readonly { key: string; versionNo: number; effectiveFrom: string; definition: unknown }[];

/**
 * A browser RuleSource over the carried versions: the version in force on `asOf` (latest `effectiveFrom` not after it), or the pinned
 * one. The server stays authoritative (it also applies `as_of_field`); this only previews with the same rules.
 */
export function ruleSourceFromVersions(rules: CarriedRules): RuleSource {
  const like = (r: CarriedRules[number]): RuleVersionLike => ({ key: r.key, versionNo: r.versionNo, definition: r.definition as RuleVersionLike["definition"] });
  return {
    resolve(key, opts) {
      const mine = rules.filter((r) => r.key === key);
      if (opts.version !== undefined) {
        const pinned = mine.find((r) => r.versionNo === opts.version);
        return pinned ? like(pinned) : null;
      }
      const inForce = mine.filter((r) => r.effectiveFrom <= opts.asOf).sort((a, b) => b.versionNo - a.versionNo)[0];
      return inForce ? like(inForce) : null;
    },
    exists: (key) => rules.some((r) => r.key === key),
  };
}
