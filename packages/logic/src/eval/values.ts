// Value helpers shared by every operator. Inside an evaluation a number is a `Dec` (results of arithmetic) or a JS
// number that arrived with the data (converted to a Dec only when an operator needs one); both mean "a number".
import type { LogicLimit, RuleEvalError, RuleEvalErrorCode, RuleTrace } from '@wb/types';
import { Dec } from '../decimal.ts';
import type { RuleSource } from '../rules/evaluate-rule.ts';
import type { Limits } from './limits.ts';
import type { TraceRecorder, TraceTally } from './trace.ts';

/** The value of a node that failed (its error is already recorded). It propagates up and leaves as `null`. */
export const POISON: unique symbol = Symbol('poison');
export type Poison = typeof POISON;

export type EvalMode = 'legacy' | 'strict';

/** What a rule call and everything nested in it share: one operation budget, one trace volume, one weigher. */
export interface Shared {
  ops: number;
  tally: TraceTally;
  weigh: (v: unknown) => number;
}

/** What the `rule` operator needs (Task 10). */
export interface CallEnv {
  readonly rules: RuleSource | undefined;
  /** How many calls enclose this evaluation (the top rule is 0). */
  readonly depth: number;
  /** The keys of the rules being evaluated, outermost first. */
  readonly stack: readonly string[];
  readonly limits: Limits;
  readonly shared: Shared;
  readonly trace: boolean;
  readonly recorder: TraceRecorder | undefined;
  /** The traces of the rules this evaluation called (filled when `trace`). */
  readonly calls: RuleTrace[];
}

/** The mutable state of one evaluation. */
export interface EvalCtx {
  readonly callEnv: CallEnv;
  /** Stop the whole evaluation with a limit error (the error is recorded). */
  stop(limit: LogicLimit, message: string, path: string): never;
  /** Weigh a list or record the rule built against the output cap (stops the evaluation when over). */
  built(v: unknown, path: string): void;
  readonly mode: EvalMode;
  readonly errors: RuleEvalError[];
  readonly params: Record<string, unknown> | undefined;
  readonly asOf: string | undefined;
  /** Evaluate a sub-expression. `scoped` is true inside a list operator, where `data` is an element, not the root. */
  ev(expr: unknown, data: unknown, path: string, scoped: boolean): unknown;
  /** Record an error and return POISON. */
  fail(code: RuleEvalErrorCode, message: string, path: string, limit?: LogicLimit, rule?: string): Poison;
  /** A number operand: a Dec, or null when it is not one (strict mode has then recorded `type_mismatch`). */
  num(v: unknown, path: string, what?: string): Dec | null;
  /** What an operator returns after `num` gave null: empty in legacy mode, POISON in strict mode. */
  bad(): null | Poison;
  /** `x / 0`: empty in legacy mode, the error `division_by_zero` in strict mode. */
  divZero(path: string): null | Poison;
  /** A `var` (strict mode: declared inputs and their defaults). Undefined means "resolve as legacy". */
  input(path: string, name: string, data: unknown, scoped: boolean, hasDefault: boolean): unknown;
  /**
   * Strict mode: a number compared with a text is a type error, and so is ordering (`ordering`: < <= > >=) a boolean,
   * a list or a record. True when it was one (and recorded).
   */
  mismatch(a: unknown, b: unknown, path: string, ordering: boolean): boolean;
  /** Count `n` operations against the budget (the evaluation stops with the limit `ops` when it is spent). */
  tick(n: number, path: string): void;
  /** Resolve a `var`-style path: the legacy (forms) paths or the strict (spec §4.1) ones. `onText`: a text walked. */
  resolve(root: unknown, path: string, onText?: (length: number) => void): unknown;
  /**
   * A lower bound of a value's JSON size in bytes, saturating just past `outputBytes`. Memoised per list and record, so
   * a value that shares one part many times (`[acc, acc]`) is weighed in linear time, though it counts every copy.
   */
  weigh(v: unknown): number;
}

/** One operator call: its raw arguments and where it is. */
export class Call {
  readonly c: EvalCtx;
  readonly op: string;
  readonly args: unknown[];
  readonly data: unknown;
  readonly path: string;
  readonly scoped: boolean;
  /** The argument was one value, not a list (`{"!": x}`), so its pointer has no index. */
  readonly single: boolean;
  constructor(c: EvalCtx, op: string, args: unknown[], data: unknown, path: string, scoped: boolean, single = false) {
    this.c = c;
    this.single = single;
    this.op = op;
    this.args = args;
    this.data = data;
    this.path = path;
    this.scoped = scoped;
  }
  /** Count `n` more operations (a list operator's element, or the size of what an operator copies). */
  tick(n = 1): void {
    this.c.tick(n, this.path);
  }
  /** Charge the work of copying values into JSON or text (`==`, `<`, `in`, `cat`): one operation per 128 bytes. */
  charge(...values: unknown[]): void {
    let n = 0;
    for (const v of values) if (v !== null && typeof v === 'object' || typeof v === 'string') n += Math.floor(this.c.weigh(v) / 128);
    if (n > 0) this.c.tick(n, this.path);
  }
  /** The JSON pointer of argument i (no index when the operator's argument is a single non-list value). */
  sub(i: number): string {
    const op = this.op.indexOf('~') < 0 && this.op.indexOf('/') < 0 ? this.op : this.op.replace(/~/g, '~0').replace(/\//g, '~1');
    return this.single ? `${this.path}/${op}` : `${this.path}/${op}/${i}`;
  }
  /** Evaluate argument i against the call's data (or against another root). */
  arg(i: number, data: unknown = this.data, scoped: boolean = this.scoped): unknown {
    return i < this.args.length ? this.c.ev(this.args[i], data, this.sub(i), scoped) : null;
  }
  /** Evaluate every argument (so independent errors are all collected); POISON if any failed. */
  all(): unknown[] | Poison {
    const out: unknown[] = new Array(this.args.length);
    let bad = false;
    for (let i = 0; i < this.args.length; i++) {
      const v = this.c.ev(this.args[i], this.data, this.sub(i), this.scoped);
      if (v === POISON) bad = true;
      out[i] = v;
    }
    return bad ? POISON : out;
  }
}
/** Extra work charged for building a text: one operation per 128 characters (a whole 100 KB text is about 800). */
export const textCost = (s: string): number => Math.floor(s.length / 128);

export type OpImpl = (k: Call) => unknown;

export const isDec = (v: unknown): v is Dec => v instanceof Dec;
/** A number value (a JS number or a Dec). */
export const isNumber = (v: unknown): boolean => typeof v === 'number' || v instanceof Dec;

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/**
 * A value with Decs turned into JSON numbers and arrays and records rebuilt as plain objects. Own keys named
 * `__proto__`, `constructor` or `prototype` are dropped when `dropProtoKeys` (strict results), else kept as own data
 * properties (defineProperty, so the prototype is never set): legacy results and text forms are as today.
 */
export function toPlain(v: unknown, dropProtoKeys = false): unknown {
  if (v === POISON || v === undefined) return null;
  if (v instanceof Dec) return v.toNumber();
  if (Array.isArray(v)) return v.map((e) => toPlain(e, dropProtoKeys));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) {
      const val = toPlain((v as Record<string, unknown>)[k], dropProtoKeys);
      if (!PROTO_KEYS.has(k)) out[k] = val;
      else if (!dropProtoKeys) Object.defineProperty(out, k, { value: val, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v;
}

type JsonType = 'null' | 'string' | 'number' | 'boolean' | 'array' | 'object';
function jsonType(v: unknown): JsonType {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof Dec) return 'number';
  const t = typeof v;
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  return 'object';
}

/** A value's text form, like jsonb's `#>> '{}'`: null for empty, scalars plainly, anything else as JSON. */
export function toText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Dec) return v.toString();
  return JSON.stringify(toPlain(v));
}

/** JSONLogic truthiness (a Dec is truthy unless zero). */
export function truthy(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (v instanceof Dec) return !v.isZero();
  if (typeof v === 'string') return v !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && v !== undefined && typeof v === 'object') return true;
  return false;
}

const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(toPlain(a)) === JSON.stringify(toPlain(b));

/** Deep-equal, or (for two scalars) equal as text: `"10" == 10` is true. */
export function looseEq(a: unknown, b: unknown): boolean {
  const an = a === undefined ? null : a;
  const bn = b === undefined ? null : b;
  if (deepEqual(an, bn)) return true;
  const scalar = (t: JsonType) => t === 'string' || t === 'number' || t === 'boolean';
  if (scalar(jsonType(an)) && scalar(jsonType(bn))) return toText(an) === toText(bn);
  return false;
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

/** Exact order of two NUMERIC numerals of any length (no Dec, so no digit limit), in linear time. */
export function compareNumerals(x: string, y: string): -1 | 0 | 1 {
  const parts = (t: string): [number, string, string] => {
    const neg = t.startsWith('-');
    const body = neg ? t.slice(1) : t;
    const dot = body.indexOf('.');
    let int = dot < 0 ? body : body.slice(0, dot);
    let frac = dot < 0 ? '' : body.slice(dot + 1);
    let i = 0;
    while (i < int.length - 1 && int.charCodeAt(i) === 48) i++;
    int = int.slice(i);
    let j = frac.length;
    while (j > 0 && frac.charCodeAt(j - 1) === 48) j--;
    frac = frac.slice(0, j);
    const zero = int === '0' && frac === '';
    return [zero ? 0 : neg ? -1 : 1, int, frac];
  };
  const [sa, ia, fa] = parts(x);
  const [sb, ib, fb] = parts(y);
  if (sa !== sb) return sa < sb ? -1 : 1;
  if (sa === 0) return 0;
  let mag: -1 | 0 | 1 = 0;
  if (ia.length !== ib.length) mag = ia.length < ib.length ? -1 : 1;
  else if (ia !== ib) mag = ia < ib ? -1 : 1;
  else if (fa !== fb) mag = fa < fb ? -1 : 1; // trailing zeros are gone, so the text order is the numeric order
  return (sa < 0 ? -mag : mag) as -1 | 0 | 1;
}

/** Numeric-aware when both sides look like numbers, else a text compare; null when either side has no text form. */
export function compare(a: unknown, b: unknown): number | null {
  const x = toText(a);
  const y = toText(b);
  if (x === null || y === null) return null;
  if (NUMERIC.test(x) && NUMERIC.test(y)) return compareNumerals(x, y);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Legacy `toNum`: numbers (finite), numeric-looking text (spaces trimmed), booleans 1/0; anything else is null. */
export function toNum(v: unknown): Dec | null {
  if (v instanceof Dec) return v;
  if (typeof v === 'number') return Number.isFinite(v) ? Dec.from(v) : null;
  if (typeof v === 'string') {
    const t = v.replace(/^ +| +$/g, '');
    return NUMERIC.test(t) ? Dec.from(t) : null;
  }
  if (typeof v === 'boolean') return v ? Dec.ONE : Dec.ZERO;
  return null;
}

/** A Dec as a JS number for counts and places (±Infinity when it does not fit). */
export const numOf = (d: Dec): number => Number(d.toString());
