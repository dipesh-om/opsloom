// The static type checker (spec §4.4). `inferType` never throws and never evaluates: it walks the expression once and
// reports every mismatch as a `type_mismatch` problem with a JSON pointer, using the same pointers as the evaluator.
//
// Laws: `+ − %` `min max` and comparisons need one kind; `×` and `÷` follow the table in §4.4; `if` branches share a
// type; dates move only through the date operators. A bare number LITERAL adopts the other operand's kind (so
// `0 - amount` is currency); a number-typed input, param or computed value never does, and neither does a computed
// constant such as `(1 + 2)` or `-(5)` (the text `-5` is a literal). `any` (untyped legacy data) and the empty literal
// fit everything, so a legacy expression over untyped data has no problems; but typed operands beside an `any` must
// still agree with each other. A text literal stands for a date only where it spells one.
import type { Problem, RuleType } from '@wb/types';
import { isAssignableType, type InferredType, type TypeEnv } from './types.ts';
import { parseDate, parseInstant } from '../eval/dates.ts';

export { isAssignableType, columnRuleType } from './types.ts';
export type { InferredType, TypeEnv } from './types.ts';

/** An inferred type, and whether it is a bare literal (which may adopt the kind of its sibling). */
interface R {
  t: InferredType;
  lit?: 'number' | 'text';
  /** The text of a text literal (a date written as text is checked against the date grammar). */
  text?: string;
}

/** Does a text literal spell a valid value of a date kind? */
function spells(r: R, kind: InferredType): boolean {
  if (r.lit !== 'text' || r.text === undefined || (kind !== 'date' && kind !== 'datetime')) return false;
  try {
    if (kind === 'date') parseDate(r.text);
    else parseInstant(r.text);
    return true;
  } catch {
    return false;
  }
}

/** The type of raw JSON data (a `var` default or a literal record): its operators are never evaluated, so never checked. */
function dataType(v: unknown): R {
  if (v === null || v === undefined) return { t: 'null' };
  if (typeof v === 'number') return { t: 'number', lit: 'number' };
  if (typeof v === 'string') return { t: 'text', lit: 'text', text: v };
  if (typeof v === 'boolean') return { t: 'boolean' };
  if (typeof v !== 'object') return { t: 'any' };
  const concreteOf = (x: unknown): RuleType | undefined => {
    const t = dataType(x).t;
    return t === 'any' || t === 'null' ? undefined : t;
  };
  if (Array.isArray(v)) {
    const ts = v.map(concreteOf);
    const first = ts[0];
    if (first === undefined || ts.some((t) => t === undefined || !(isAssignableType(t, first) && isAssignableType(first, t)))) return { t: 'any' };
    return { t: { list: first } };
  }
  const fields: Record<string, RuleType> = {};
  for (const k of Object.keys(v)) {
    const c = concreteOf((v as Record<string, unknown>)[k]);
    if (c === undefined) return { t: 'any' };
    fields[k] = c;
  }
  return { t: { record: fields } };
}

const has = Object.prototype.hasOwnProperty;
const isList = (t: InferredType): t is { list: RuleType } => typeof t === 'object' && t !== null && 'list' in t;
const isRecord = (t: InferredType): t is { record: Record<string, RuleType> } => typeof t === 'object' && t !== null && 'record' in t;
const isArith = (t: InferredType) => t === 'number' || t === 'currency';
const COMPARE = new Set(['==', '===', '!=', '!==', '<', '<=', '>', '>=']);
const LIST_FNS = new Set(['filter', 'map', 'reduce', 'all', 'some', 'none', 'find']);

function typeEq(a: InferredType, b: InferredType): boolean {
  return isAssignableType(a, b) && isAssignableType(b, a);
}
/** A type that can be an element or field type (RuleType), or undefined for `any`/`null`. */
const concrete = (t: InferredType): RuleType | undefined => (t === 'any' || t === 'null' ? undefined : t);
const describe = (t: InferredType): string => (typeof t === 'string' ? t : isList(t) ? `list of ${describe(t.list)}` : 'record');

class Checker {
  readonly problems: Problem[] = [];
  readonly env: TypeEnv;
  /** `reduce` scopes whose accumulator started as a bare number literal (it adopts a kind like one). */
  private readonly literalAccumulators = new WeakSet<object>();
  constructor(env: TypeEnv) {
    this.env = env;
  }

  err(path: string, message: string): InferredType {
    this.problems.push({ level: 'error', code: 'type_mismatch', message, path });
    return 'any';
  }

  paramType(name: string): InferredType {
    if (!has.call(this.env.params, name)) return 'any';
    const p = this.env.params[name] as RuleType | { type: RuleType };
    return typeof p === 'object' && p !== null && 'type' in p ? (p as { type: RuleType }).type : (p as RuleType);
  }

  /** The type of a `var` path read from `root` ('inputs': the top level, whose fields are the declared inputs). */
  varType(root: InferredType | 'inputs', path: string): InferredType {
    const trimmed = path.trim();
    if (trimmed === '' || trimmed === '$') return root === 'inputs' ? 'any' : root;
    const segs = trimmed.replace(/^\$\./, '').split('.');
    let cur: InferredType = 'any';
    segs.forEach((seg, i) => {
      if (i === 0) {
        if (root === 'inputs') cur = has.call(this.env.inputs, seg) ? this.env.inputs[seg] : 'any';
        else cur = this.step(root, seg);
      } else cur = this.step(cur, seg);
    });
    return cur;
  }

  step(cur: InferredType, seg: string): InferredType {
    if (isRecord(cur)) return has.call(cur.record, seg) ? cur.record[seg] : 'any';
    if (isList(cur)) return seg === 'length' ? 'number' : /^ *[+-]?[0-9]+$/.test(seg) ? cur.list : 'any';
    if (cur === 'text') return seg === 'length' ? 'number' : 'any';
    return 'any';
  }

  /**
   * One type for operands that must share a kind, or undefined after a problem was reported. `textLiteralDates`: a
   * text literal may stand for a date in a comparison (`day >= "2026-04-01"`).
   */
  unify(rs: R[], path: string, what: string, textLiteralDates = false): InferredType | undefined {
    if (rs.some((r) => r.t === 'any')) {
      // An untyped operand fits anything, but the typed (non-literal) operands beside it must still agree: `any`
      // never hides a currency and a number in one sum. Literals next to `any` are not judged (legacy data).
      const typed = rs.filter((r) => r.t !== 'any' && r.t !== 'null' && r.lit === undefined);
      if (typed.length > 1 && this.unify(typed, path, what, textLiteralDates) === undefined) return undefined;
      return 'any';
    }
    const real = rs.filter((r) => r.t !== 'null');
    if (real.length === 0) return 'null';
    const anchor = real.find((r) => r.lit === undefined) ?? real[0];
    for (const r of real) {
      if (r === anchor || typeEq(r.t, anchor.t)) continue;
      if (r.lit === 'number' && anchor.t === 'currency') continue;
      if (anchor.lit === 'number' && r.t === 'currency' && r.lit === undefined) continue; // all others are literals
      if (textLiteralDates && spells(r, anchor.t)) continue;
      if (textLiteralDates && spells(anchor, r.t)) continue;
      this.err(path, `${what} need the same kind of value, got ${describe(anchor.t)} and ${describe(r.t)}.`);
      return undefined;
    }
    // A literal is the anchor only when every operand is one; a typed (non-literal) sibling decides the kind.
    const typed = real.find((r) => r.lit === undefined);
    if (typed) return typed.t;
    return real.some((r) => r.t === 'currency') ? 'currency' : anchor.t;
  }

  /** `unify` for the arithmetic operators: the kind must also be a number or currency. */
  arithmetic(rs: R[], path: string, what: string): InferredType {
    const u = this.unify(rs, path, what);
    if (u === undefined) return 'any';
    if (u === 'any') return 'any';
    if (u === 'null') return 'number';
    if (!isArith(u)) return this.err(path, `${what} need numbers or currency, got ${describe(u)}.`);
    return u;
  }

  infer(expr: unknown, path: string, root: InferredType | 'inputs'): R {
    if (expr === null || expr === undefined) return { t: 'null' };
    if (typeof expr === 'number') return { t: 'number', lit: 'number' };
    if (typeof expr === 'string') return { t: 'text', lit: 'text', text: expr };
    if (typeof expr === 'boolean') return { t: 'boolean' };
    if (Array.isArray(expr)) {
      const items = expr.map((e, i) => this.infer(e, `${path}/${i}`, root));
      const u = items.length === 0 ? 'any' : this.unify(items, path, 'List items') ?? 'any';
      const c = concrete(u);
      return { t: c === undefined ? 'any' : { list: c } };
    }
    if (typeof expr !== 'object') return { t: 'any' };
    const keys = Object.keys(expr);
    // A literal record is returned raw by the evaluator: data, not expressions.
    if (keys.length !== 1) return { t: dataType(expr).t };
    const op = keys[0];
    const raw = (expr as Record<string, unknown>)[op];
    if (op === 'var' && typeof root === 'object' && this.literalAccumulators.has(root) && (raw === 'accumulator' || (Array.isArray(raw) && raw.length === 1 && raw[0] === 'accumulator'))) {
      return { t: 'number', lit: 'number' };
    }
    return { t: this.call(op, raw, path, root) };
  }

  call(op: string, raw: unknown, path: string, root: InferredType | 'inputs'): InferredType {
    const single = !Array.isArray(raw);
    const args: unknown[] = single ? [raw] : (raw as unknown[]);
    const opSeg = op.replace(/~/g, '~0').replace(/\//g, '~1');
    const at = (i: number) => (single ? `${path}/${opSeg}` : `${path}/${opSeg}/${i}`);
    const here = path;
    const sub = (i: number, r: InferredType | 'inputs' = root): R => this.infer(args[i], at(i), r);
    const all = (): R[] => args.map((_, i) => sub(i));

    switch (op) {
      case 'var': {
        const name = args[0];
        const t = typeof name === 'string' ? this.varType(root, name) : (sub(0), 'any');
        if (args.length > 1 && t !== 'any') {
          // The default is returned raw (never evaluated), so it is data; it must still be a value of the same kind.
          const d = dataType(args[1]);
          const fits = d.t === 'any' || d.t === 'null' || isAssignableType(d.t, t) || (d.lit === 'number' && t === 'currency') || spells(d, t);
          if (!fits) this.err(at(1), `The default is ${describe(d.t)} but the value is ${describe(t)}.`);
        }
        return t;
      }
      case 'param':
        return typeof args[0] === 'string' ? this.paramType(args[0]) : 'any';
      case 'rule':
        return this.rule(args, path, root);
      case '+':
      case '-':
      case '%':
      case 'min':
      case 'max':
        return args.length === 0 ? 'any' : this.arithmetic(all(), here, `Operands of "${op}"`);
      case '*': {
        const rs = all();
        if (rs.some((r) => r.t === 'any')) {
          if (rs.filter((r) => r.t === 'currency').length > 1) return this.err(here, 'Currency times currency is not allowed.');
          return 'any';
        }
        const bad = rs.find((r) => r.t !== 'null' && !isArith(r.t));
        if (bad) return this.err(here, `"*" needs numbers or currency, got ${describe(bad.t)}.`);
        const currencies = rs.filter((r) => r.t === 'currency').length;
        if (currencies > 1) return this.err(here, 'Currency times currency is not allowed.');
        return currencies === 1 ? 'currency' : 'number';
      }
      case '/': {
        const rs = all();
        if (rs.length < 2 || rs.some((r) => r.t === 'any')) return 'any';
        const [a, b] = [rs[0].t, rs[1].t];
        if (!(isArith(a) || a === 'null') || !(isArith(b) || b === 'null')) return this.err(here, '"/" needs numbers or currency.');
        if (a === 'currency') return b === 'currency' ? 'number' : 'currency';
        if (b === 'currency') return this.err(here, 'A number cannot be divided by currency.');
        return 'number';
      }
      case 'abs':
      case 'round':
      case 'floor':
      case 'ceil': {
        const rs = all();
        if (rs.length > 1 && rs[1].t !== 'any' && rs[1].t !== 'null' && rs[1].t !== 'number') this.err(at(1), `Decimal places must be a number, got ${describe(rs[1].t)}.`);
        if (rs.length === 0 || rs[0].t === 'any') return 'any';
        if (rs[0].t === 'null') return 'number';
        return isArith(rs[0].t) ? rs[0].t : this.err(at(0), `"${op}" needs a number or currency, got ${describe(rs[0].t)}.`);
      }
      case '==': case '===': case '!=': case '!==': case '<': case '<=': case '>': case '>=':
        this.unify(all(), here, 'Compared values', true);
        return 'boolean';
      case 'if':
      case '?:': {
        const rs = all();
        const branches: R[] = [];
        for (let i = 1; i < rs.length; i += 2) branches.push(rs[i]);
        if (rs.length % 2 === 1 && rs.length > 1) branches.push(rs[rs.length - 1]);
        else if (rs.length === 1) branches.push(rs[0]);
        return branches.length === 0 ? 'null' : this.unify(branches, here, 'The branches of "if"') ?? 'any';
      }
      case 'coalesce':
        return this.unify(all(), here, 'The values of "coalesce"') ?? 'any';
      case 'and':
      case 'or': {
        const rs = all();
        return rs.length > 0 && rs.every((r) => r.t === 'boolean') ? 'boolean' : 'any';
      }
      case '!':
      case '!!':
      case 'in':
        all();
        return 'boolean';
      case 'cat':
      case 'substr':
      case 'lower':
      case 'upper':
      case 'trim':
        all();
        return 'text';
      case 'length':
        all();
        return 'number';
      case 'missing':
      case 'missing_some':
        all();
        return { list: 'text' };
      case 'merge': {
        const rs = all();
        const lists = rs.filter((r) => isList(r.t));
        if (rs.length === 0 || lists.length !== rs.length) return 'any';
        return this.unify(lists.map((r) => ({ t: (r.t as { list: RuleType }).list })), here, 'Merged lists') === undefined ? 'any' : lists[0].t;
      }
      case 'sum':
      case 'count':
      case 'filter':
      case 'map':
      case 'reduce':
      case 'all':
      case 'some':
      case 'none':
      case 'find':
        return this.listOp(op, args, path, at, root);
      case 'add_days': return this.dateOp(args, at, path, root, ['date', 'number'], 'date');
      case 'add_minutes': return this.dateOp(args, at, path, root, ['datetime', 'number'], 'datetime');
      case 'days_between': return this.dateOp(args, at, path, root, ['date', 'date'], 'number');
      case 'local_date': return this.dateOp(args, at, path, root, ['datetime', 'text'], 'date');
      case 'day_of_week': return this.dateOp(args, at, path, root, ['date'], 'number');
      case 'week_start':
      case 'month_start': return this.dateOp(args, at, path, root, ['date'], 'date');
      default:
        // An unknown operator is refused by validation (Task 10); its operands are still checked.
        all();
        return 'any';
    }
  }

  dateOp(args: unknown[], at: (i: number) => string, path: string, root: InferredType | 'inputs', want: InferredType[], result: InferredType): InferredType {
    let ok = true;
    args.forEach((a, i) => {
      const r = this.infer(a, at(i), root);
      const w = want[i];
      if (w === undefined || r.t === 'any' || r.t === 'null') return;
      if (isAssignableType(r.t, w)) return;
      if (spells(r, w)) return; // a date written as text
      ok = false;
      this.err(at(i), `Expected ${w}, got ${describe(r.t)}.`);
    });
    void path;
    return ok ? result : 'any';
  }

  elementOf(t: InferredType): InferredType {
    return isList(t) ? t.list : 'any';
  }

  listOp(op: string, args: unknown[], path: string, at: (i: number) => string, root: InferredType | 'inputs'): InferredType {
    const list = args.length > 0 ? this.infer(args[0], at(0), root).t : 'any';
    if (list !== 'any' && list !== 'null' && !isList(list)) this.err(at(0), `"${op}" needs a list, got ${describe(list)}.`);
    const el = this.elementOf(list);
    let fn: InferredType = 'any';
    if (op === 'reduce') {
      const init: R = args.length > 2 ? this.infer(args[2], at(2), root) : { t: 'any' };
      const acc = init.t === 'null' ? 'any' : init.t;
      const scope: InferredType = el !== 'any' && acc !== 'any' && concrete(el) && concrete(acc) ? { record: { current: el as RuleType, accumulator: acc as RuleType } } : 'any';
      // A bare number literal start (`reduce(lines, current + accumulator, 0)`) adopts a kind like any other literal:
      // the accumulator is the kind the step gives.
      const literalStart = init.lit === 'number' && typeof scope === 'object';
      if (literalStart) this.literalAccumulators.add(scope as object);
      const step = args.length > 1 ? this.infer(args[1], at(1), scope) : { t: 'any' as InferredType };
      if (literalStart) {
        if (step.t === 'any' || step.t === 'null') return 'any';
        if (isArith(step.t)) return step.t;
        return this.err(at(1), `Each step of "reduce" gives ${describe(step.t)}, but the accumulator is a number.`);
      }
      if (acc !== 'any' && step.t !== 'any' && step.t !== 'null' && !isAssignableType(step.t, acc) && !(step.lit === 'number' && acc === 'currency')) {
        this.err(at(1), `Each step of "reduce" gives ${describe(step.t)}, but the accumulator is ${describe(acc)}.`);
      }
      return acc;
    }
    if (args.length > 1) fn = this.infer(args[1], at(1), el).t;
    switch (op) {
      case 'count': return 'number';
      case 'filter': return isList(list) ? list : 'any';
      case 'map': { const c = concrete(fn); return c === undefined ? 'any' : { list: c }; }
      case 'find': return el;
      case 'sum': {
        const basis = args.length > 1 ? fn : el;
        return isArith(basis) ? basis : 'any';
      }
      default: return 'boolean';
    }
  }

  rule(args: unknown[], path: string, root: InferredType | 'inputs'): InferredType {
    const at = (i: number) => `${path}/rule/${i}`;
    const key = args[0];
    const bound = args[1];
    const version = args[2] as { version?: unknown } | undefined;
    const given: [string, R, string][] = [];
    if (bound !== null && typeof bound === 'object' && !Array.isArray(bound)) {
      for (const name of Object.keys(bound)) {
        given.push([name, this.infer((bound as Record<string, unknown>)[name], `${at(1)}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`, root), name]);
      }
    }
    const v = version && typeof version.version === 'number' ? version.version : undefined;
    const callee = typeof key === 'string' && this.env.callee ? this.env.callee(key, v) : null;
    if (!callee) return 'any';
    for (const [name, r, pointer] of given) {
      if (!has.call(callee.inputs, name)) continue;
      const want = callee.inputs[name];
      const adopts = r.lit === 'number' && want === 'currency';
      if (!adopts && !isAssignableType(r.t, want)) {
        this.err(`${at(1)}/${pointer.replace(/~/g, '~0').replace(/\//g, '~1')}`, `Input "${name}" of "${String(key)}" is ${describe(want)}, got ${describe(r.t)}.`);
      }
    }
    return callee.output;
  }
}

/** The type of an expression, and every type problem in it. */
export function inferType(expr: unknown, env: TypeEnv): { type: InferredType; problems: Problem[] } {
  const checker = new Checker(env);
  try {
    const r = checker.infer(expr, '', 'inputs');
    return { type: r.t, problems: checker.problems };
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return { type: 'any', problems: [{ level: 'error', code: 'invalid_definition', message: 'The expression is nested too deeply to check.', path: '' }] };
  }
}
