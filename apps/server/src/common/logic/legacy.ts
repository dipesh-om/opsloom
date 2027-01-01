import { Logger } from '@nestjs/common';
import { truthy as formsTruthy } from '@wb/forms/logic';
import { evaluate, LOGIC_OPERATORS_V2, type RuleSource } from '@wb/logic';
import type { RuleEvalError, RuleTrace } from '@wb/types';
import { ALLOWED_OPS, applyInflowLogic, inflowTruthy } from './inflow-jsonlogic';

// The forms dialect (workflow checks, guards, conditions, effect values) always runs on @wb/logic in legacy mode, and a
// runtime error is a value of `errors[]`, never a throw: the condition counts as false (fails closed) and the caller
// records the error (A11, decided 2026-10-06). The Inflow dialect keeps json-logic-js and takes the new evaluator only
// when it uses an operator its own evaluator lacks (`rule`, `param`, or any newer operator).

const log = new Logger('Logic');

// Forms rules ran with no text, list, depth or node caps before A11 (`NO_CAPS` in packages/forms/src/logic/logic.ts, not
// exported); keep that, or a stored expression that used to compute a value would now fail closed. The ops budget stays.
const FORMS_NO_CAPS = { textBytes: Infinity, listItems: Infinity, outputBytes: 64 * 1024 * 1024, depth: Infinity, nodes: Infinity } as const;

export type LegacyDialect = 'forms' | 'inflow';

export interface LegacyOptions {
  dialect: LegacyDialect;
  rules?: RuleSource;
  asOf?: string;
  /** Collect the traces of the rules called (new evaluator only). */
  trace?: boolean;
}

export interface LegacyResult {
  value: unknown;
  errors: RuleEvalError[];
  /** The traces of the rules called, when `trace` was asked for and the new evaluator ran. */
  calls?: RuleTrace[];
}

const V2: ReadonlySet<string> = new Set(LOGIC_OPERATORS_V2);

/** True when `expr` needs the new evaluator: always for forms; for Inflow when any operator is outside json-logic-js's allowlist, or is `rule` or `param`. */
export function usesNewOps(expr: unknown, dialect: LegacyDialect = 'forms'): boolean {
  if (dialect === 'forms') return true;
  const old = ALLOWED_OPS;
  const walk = (e: unknown): boolean => {
    if (Array.isArray(e)) return e.some(walk);
    if (e === null || typeof e !== 'object') return false;
    const keys = Object.keys(e);
    if (keys.length !== 1) return false; // a literal object
    const op = keys[0]!;
    // New: `rule`/`param`, or a v2 operator the old evaluator lacks. An operator unknown to both stays on the old path,
    // where the Inflow guard rejects it (invalid_config).
    if (op === 'rule' || op === 'param' || (!old.has(op) && V2.has(op))) return true;
    const args = (e as Record<string, unknown>)[op];
    return walk(args);
  };
  return walk(expr);
}

// One line per distinct error message a minute: a broken rule on a busy table would otherwise log on every evaluation.
const WARN_EVERY_MS = 60_000;
const warned = new Map<string, number>();
function warnOnce(message: string): void {
  const now = Date.now();
  const last = warned.get(message);
  if (last !== undefined && now - last < WARN_EVERY_MS) return;
  if (warned.size >= 200) warned.clear();
  warned.set(message, now);
  log.warn(message);
}

export function evalLegacy(expr: unknown, data: unknown, opts: LegacyOptions): LegacyResult {
  if (usesNewOps(expr, opts.dialect)) {
    const r = evaluate(expr, data, { mode: 'legacy', ...(opts.dialect === 'forms' ? { limits: FORMS_NO_CAPS } : {}), ...(opts.rules ? { rules: opts.rules } : {}), ...(opts.asOf ? { asOf: opts.asOf } : {}), ...(opts.trace ? { trace: true } : {}) });
    // the code and path only: an evaluator message may quote input values
    if (r.errors.length > 0) warnOnce(`${opts.dialect} rule error: ${r.errors.map((e) => `${e.code}@${e.path ?? ''}`).join(', ')}`);
    return { value: r.value, errors: r.errors, ...(r.calls ? { calls: r.calls } : {}) };
  }
  // Inflow keeps json-logic-js: it throws `invalid_config` from the guard or what json-logic-js throws. Callers keep handling that.
  return { value: applyInflowLogic(expr, data), errors: [] };
}

/** The truthiness of `evalLegacy`'s value by the dialect's own `truthy`; an evaluator error is `passed: false, errored: true` (fails closed). */
export function passesLegacyChecked(expr: unknown, data: unknown, opts: LegacyOptions): { passed: boolean; errored: boolean } {
  const r = evalLegacy(expr, data, opts);
  if (r.errors.length > 0) return { passed: false, errored: true };
  return { passed: opts.dialect === 'forms' ? formsTruthy(r.value) : inflowTruthy(r.value), errored: false };
}

/**
 * Operators of `expr` the evaluator does not know (`rule`, `param` and the v2 operators count as known); publish rejects them.
 * The second item of a `rule` call is a map of inputs (its keys are input names, not operators), so only its values are
 * walked. A `var` default is scanned too: it is inert at runtime, but publish keeps rejecting an unknown operator there.
 */
export function unknownLogicOpsV2(expr: unknown): string[] {
  const out = new Set<string>();
  const known = (op: string): boolean => op === 'rule' || op === 'param' || V2.has(op);
  const walk = (e: unknown): void => {
    if (Array.isArray(e)) return e.forEach(walk);
    if (e === null || typeof e !== 'object') return;
    const keys = Object.keys(e);
    if (keys.length !== 1) return;
    const op = keys[0]!;
    if (!known(op)) out.add(op);
    const args = (e as Record<string, unknown>)[op];
    if (op === 'rule' && Array.isArray(args)) {
      args.forEach((a, i) => {
        if (i === 1 && a !== null && typeof a === 'object' && !Array.isArray(a)) Object.values(a).forEach(walk);
        else if (i !== 2) walk(a);
      });
      return;
    }
    walk(args);
  };
  walk(expr);
  return [...out];
}
