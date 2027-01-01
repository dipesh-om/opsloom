// The rules evaluator (spec §4): JSONLogic superset, exact decimals, two modes. `evaluate` never throws.
import { LOGIC_LIMITS, type LogicLimit, type RuleEvalError, type RuleInputDecl, type RuleEvalErrorCode, type RuleTrace, type TraceNode } from '@wb/types';
import { Dec, DecError } from '../decimal.ts';
import { FORMS_OPS } from './ops-forms.ts';
import { INFLOW_OPS } from './ops-inflow.ts';
import { NEW_OPS } from './ops-new.ts';
import { strictHooks } from './strict.ts';
import { printExpr } from '../text/print.ts';
import { classifyRangeError, sizeProblem, textOver, type Limits } from './limits.ts';
import { TraceRecorder } from './trace.ts';
import { Call, POISON, toNum, toPlain, type CallEnv, type EvalCtx, type EvalMode, type OpImpl, type Shared } from './values.ts';
import { ruleOp } from '../rules/calls.ts';
import type { RuleSource } from '../rules/evaluate-rule.ts';

import { pathFor } from './paths.ts';

export { resolvePath, resolveLegacyPath } from './paths.ts';
export type { EvalMode } from './values.ts';

export type { RuleSource, RuleVersionLike } from '../rules/evaluate-rule.ts';

export interface EvalOptions {
  mode: EvalMode;
  params?: Record<string, unknown>;
  asOf?: string;
  rules?: RuleSource;
  limits?: Partial<Limits>;
  trace?: boolean;
  /** How many rule calls enclose this evaluation (default 0). */
  callDepth?: number;
  /** The keys of the rules being evaluated, outermost first (a `rule` call to one of them is a loop). */
  callStack?: readonly string[];
  /** The budget of an enclosing evaluation (operations, trace volume): a called rule spends the caller's. */
  shared?: Shared;
  /** Strict mode: the declared inputs (`var` of a missing required one is `missing_input`; defaults apply). */
  inputs?: Record<string, RuleInputDecl>;
  /** Operator names to treat as unknown (`Unsupported rule operator`), e.g. `rule` and `param` on the forms paths. */
  denyOps?: readonly string[];
}
export interface EvalResult {
  value: unknown;
  errors: RuleEvalError[];
  nodes?: TraceNode[];
  /** The traces of the rules called (when `trace`). */
  calls?: RuleTrace[];
}

/** The most errors one evaluation reports. */
const MAX_ERRORS = 20;

/** Thrown to unwind the whole evaluation when a limit is hit (the error is already recorded). */
const STOP: unique symbol = Symbol('stop');
const fmt = (n: number) => n.toLocaleString('en-US');

const OPS = new Map<string, OpImpl>([...FORMS_OPS, ...INFLOW_OPS, ...NEW_OPS, ['rule', ruleOp]]);
Object.freeze(OPS); // a Map's entries stay settable; nothing mutates it after module load (only `get` is used)

/** The allowlist of operator names. Tasks 5 and 6 add theirs. */
export const LOGIC_OPERATORS_V2: readonly string[] = Object.freeze([...OPS.keys()]);

const LEGACY_HOOKS = {
  num: (v: unknown) => toNum(v),
  bad: () => null,
  divZero: () => null,
  input: () => undefined,
  mismatch: () => false,
};

/** Operators that only read a value the caller passed in: what they return is not weighed (see `checkSize`). */
const READS = new Set(['var', 'param']);

/**
 * A lower bound of the JSON size of `v` in bytes, saturating at `cap + 1`. Lists and records are memoised, so a value
 * built by sharing (`[acc, acc]` in a reduce, 2^n leaves after n steps) is weighed in time linear in its distinct parts.
 */
export function weigher(cap: number): (v: unknown) => number {
  const memo = new WeakMap<object, number>();
  const over = cap + 1;
  const weigh = (v: unknown): number => {
    if (v === null || v === undefined) return 4;
    if (typeof v === 'string') return v.length + 2;
    if (typeof v === 'number') return String(v).length;
    if (typeof v === 'boolean') return 5;
    if (v instanceof Dec) return v.toString().length;
    if (typeof v !== 'object') return 4;
    const known = memo.get(v);
    if (known !== undefined) return known;
    let n = 2;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length && n <= cap; i++) n += weigh(v[i]) + 1;
    } else {
      for (const k of Object.keys(v)) {
        n += k.length + 4 + weigh((v as Record<string, unknown>)[k]);
        if (n > cap) break;
      }
    }
    const w = Math.min(n, over);
    memo.set(v, w);
    return w;
  };
  return weigh;
}

/**
 * An upper bound of the JSON size in bytes of a plain value (what `toPlain` returns), saturating at `cap + 1`: a number is
 * at most 25 characters, a text at most 6 bytes a UTF-16 unit (a control character escapes to \u00XX) plus its quotes.
 * When the bound is within the cap the real size is too, so the result need not be serialised just to be measured.
 */
function jsonUpper(v: unknown, cap: number): number {
  let n = 0;
  const walk = (x: unknown): void => {
    if (n > cap) return;
    if (x === null || x === undefined) n += 4;
    else if (typeof x === 'string') n += x.length * 6 + 2;
    else if (typeof x === 'number') n += 25;
    else if (typeof x === 'boolean') n += 5;
    else if (Array.isArray(x)) {
      n += 2;
      for (let i = 0; i < x.length && n <= cap; i++) {
        n += 1;
        walk(x[i]);
      }
    } else if (typeof x === 'object') {
      n += 2;
      for (const k of Object.keys(x as object)) {
        n += k.length * 6 + 4;
        walk((x as Record<string, unknown>)[k]);
        if (n > cap) return;
      }
    } else n += cap + 1; // anything else: let the real serialiser decide
  };
  walk(v);
  return n;
}

function createCtx(opts: EvalOptions, limits: Limits, recorder: TraceRecorder | undefined, shared: Shared, callEnv: CallEnv): EvalCtx {
  const errors: RuleEvalError[] = [];
  const weigh = shared.weigh;
  const stop = (limit: LogicLimit, message: string, path: string): never => {
    ctx.fail('limit', message, path, limit);
    throw STOP;
  };
  /**
   * A result that is too big stops the evaluation. A list or record the rule built (not one it only read) may not be
   * larger than the output limit as JSON: copies of it (the output, `==`, `cat`, a trace) would cost more than that.
   */
  const checkSize = (v: unknown, path: string, built: boolean) => {
    if (typeof v === 'string') {
      if (textOver(v, limits.textBytes)) stop('textBytes', `A text is longer than ${fmt(limits.textBytes)} bytes (textBytes).`, path);
      return;
    }
    if (Array.isArray(v) && v.length > limits.listItems) stop('listItems', `A list has more than ${fmt(limits.listItems)} items (listItems).`, path);
    if (built && v !== null && typeof v === 'object' && !(v instanceof Dec) && weigh(v) > limits.outputBytes) {
      stop('outputBytes', `A value is larger than ${fmt(limits.outputBytes)} bytes (outputBytes).`, path);
    }
  };
  const hooks = opts.mode === 'strict' ? strictHooks((c, m, p) => ctx.fail(c, m, p), opts.inputs) : LEGACY_HOOKS;
  const ctx: EvalCtx = {
    mode: opts.mode,
    errors,
    params: opts.params,
    asOf: opts.asOf,
    resolve: pathFor(opts.mode),
    weigh,
    callEnv,
    stop,
    built: (v, path) => checkSize(v, path, true),
    tick(n, path) {
      shared.ops += n;
      if (shared.ops > limits.ops) stop('ops', `The rule did more than ${fmt(limits.ops)} operations (ops).`, path);
    },
    ev(expr, data, path, scoped) {
      if (expr === null || expr === undefined) return null;
      if (Array.isArray(expr)) {
        const out: unknown[] = new Array(expr.length);
        let bad = false;
        for (let i = 0; i < expr.length; i++) {
          const v = ctx.ev(expr[i], data, `${path}/${i}`, scoped);
          if (v === POISON) bad = true;
          out[i] = v;
        }
        if (bad) return POISON;
        checkSize(out, path, true);
        return out;
      }
      if (typeof expr !== 'object') return expr;
      const keys = Object.keys(expr);
      if (keys.length !== 1) return expr; // a literal record
      const op = keys[0];
      const impl = opts.denyOps?.includes(op) ? undefined : OPS.get(op);
      if (impl === undefined) return ctx.fail('invalid_argument', `Unsupported rule operator "${op}".`, path);
      const raw = (expr as Record<string, unknown>)[op];
      const k = new Call(ctx, op, Array.isArray(raw) ? raw : [raw], data, path, scoped, !Array.isArray(raw));
      ctx.tick(1, path);
      let result: unknown;
      try {
        result = impl(k);
      } catch (e) {
        if (!(e instanceof DecError)) throw e;
        result = ctx.fail(e.code as RuleEvalErrorCode, e.message, path);
      }
      if (result !== POISON) checkSize(result, path, !READS.has(op));
      if (recorder) recorder.record(path, op, expr, result);
      return result;
    },
    fail(code, message, path, limit, rule) {
      // The same error at the same place is reported once (a list operator visits the node per element).
      const dup = errors.some((x) => x.code === code && x.path === path && x.message === message && x.limit === limit && x.rule === rule);
      if (!dup && errors.length < MAX_ERRORS) {
        const e: RuleEvalError = { code, message, path };
        if (limit) e.limit = limit;
        if (rule !== undefined) e.rule = rule;
        errors.push(e);
      }
      return POISON;
    },
    ...hooks,
  };
  return ctx;
}

/**
 * One evaluation: the context, the errors and the trace, shared by everything a rule runs (an expression, the cells of a
 * decision table, the lines of a term list, the rules it calls), so the limits, the operation budget and the trace
 * volume apply to the whole.
 */
export interface Session {
  readonly ctx: EvalCtx;
  readonly errors: RuleEvalError[];
  readonly recorder: TraceRecorder | undefined;
  readonly calls: RuleTrace[];
  readonly limits: Limits;
  readonly shared: Shared;
  /** A limit stopped the evaluation: nothing more may run. */
  readonly stopped: boolean;
  /** Evaluate an expression: its value (Decs as they are) or POISON. Never throws. */
  run(expr: unknown, data: unknown, path: string, scoped?: boolean): unknown;
  /** Run host code that calls `ctx`: a limit or a decimal error unwinds to here and comes back as POISON. */
  guard<T>(fn: () => T): T | typeof POISON;
  /** A value that leaves the evaluation: plain JSON, within the output cap, or null (with the error recorded). */
  finish(v: unknown): unknown;
}

export function openSession(opts: EvalOptions): Session {
  const limits: Limits = { ...LOGIC_LIMITS, ...opts.limits };
  const paramNames = opts.params ? Object.keys(opts.params) : [];
  const shared: Shared = opts.shared ?? { ops: 0, tally: { nodes: 0, spent: 0 }, weigh: weigher(limits.outputBytes) };
  const recorder = opts.trace ? new TraceRecorder((e) => printExpr(e, { params: paramNames }), { weigh: shared.weigh, bytes: limits.outputBytes }, shared.tally) : undefined;
  const calls: RuleTrace[] = [];
  const callEnv: CallEnv = { rules: opts.rules, depth: opts.callDepth ?? 0, stack: opts.callStack ?? [], limits, shared, trace: recorder !== undefined, recorder, calls };
  const ctx = createCtx(opts, limits, recorder, shared, callEnv);
  let stopped = false;
  const guard = <T,>(fn: () => T): T | typeof POISON => {
    try {
      return fn();
    } catch (e) {
      if (e === STOP) stopped = true;
      else if (e instanceof DecError) ctx.fail(e.code as RuleEvalErrorCode, e.message, '');
      else if (e instanceof RangeError) {
        const c = classifyRangeError(e);
        if (c) ctx.fail('limit', c.message, '', c.limit);
        else ctx.fail('invalid_argument', e.message, '');
        stopped = true;
      } else ctx.fail('invalid_argument', e instanceof Error ? e.message : 'evaluation failed', '');
      return POISON;
    }
  };
  return {
    ctx,
    errors: ctx.errors,
    recorder,
    calls,
    limits,
    shared,
    get stopped() {
      return stopped;
    },
    run(expr, data, path, scoped = false) {
      if (stopped) return POISON;
      // Size is checked before anything runs, so the recursion below is at most `depth` levels deep.
      const size = sizeProblem(expr, limits);
      if (size) return ctx.fail('limit', size.message, path, size.limit);
      return guard(() => ctx.ev(expr, data, path, scoped));
    },
    guard,
    finish(v) {
      if (v === POISON || stopped) return null;
      const out = guard(() => {
        const value = toPlain(v, opts.mode === 'strict');
        if (value !== null && jsonUpper(value, limits.outputBytes) > limits.outputBytes) {
          const json = JSON.stringify(value);
          if (json !== undefined && textOver(json, limits.outputBytes)) {
            ctx.fail('limit', `The result is larger than ${fmt(limits.outputBytes)} bytes (outputBytes).`, '', 'outputBytes');
            return null;
          }
        }
        return value;
      });
      return out === POISON ? null : out;
    },
  };
}

export function evaluate(expr: unknown, data: unknown, opts: EvalOptions): EvalResult {
  const s = openSession(opts);
  const value = s.finish(s.run(expr, data, ''));
  return { value, errors: s.errors, ...(s.recorder ? { nodes: s.recorder.nodes, calls: s.calls } : {}) };
}
