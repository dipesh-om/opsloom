// Evaluating a rule version (spec §5.1): defaults and coercion of the inputs, the kind's body in strict mode, the output
// type. Synchronous; a code rule is `runRule`'s business (Task 13). Everything goes through one `Session`, so the limits,
// the operation budget and the trace volume cover the body and every rule it calls.
import { LOGIC_LIMITS, type LogicLimit, type RuleDefinition, type RuleEvalErrorCode, type RuleTrace, type RuleType } from '@wb/types';
import { Dec, DecError } from '../decimal.ts';
import { DateArgError, parseDate, parseInstant } from '../eval/dates.ts';
import { openSession, type Session } from '../eval/evaluate.ts';
import { textOver, type Limits } from '../eval/limits.ts';
import { POISON, isNumber, toPlain, type Shared } from '../eval/values.ts';
import { evalDecisionTable, tableShapeIssues } from './decision-table.ts';
import { evalExpression } from './expression.ts';
import { evalTermList, termListShapeIssues } from './term-list.ts';

export interface RuleVersionLike {
  key: string | null;
  versionNo: number | null;
  definition: RuleDefinition;
}

/** Synchronous: the server preloads callees (Task 23), the browser gets them inside definitions. */
export interface RuleSource {
  /** The version of `key` in force on `asOf`, or the pinned `version`; null when there is none. */
  resolve(key: string, opts: { asOf: string; version?: number }): RuleVersionLike | null;
  /** Does a rule with this key exist at all? Lets a call tell `not_in_force` from `unknown_rule`. Optional. */
  exists?(key: string): boolean;
}

export interface EvaluateRuleOptions {
  /** The evaluation date. Optional for a rule that neither reads `as_of` nor calls a rule (there is no clock: spec §3). */
  asOf?: string;
  rules?: RuleSource;
  trace?: boolean;
  limits?: Partial<Limits>;
  /** How many calls enclose this rule (default 0; the top rule). */
  callDepth?: number;
  /** The keys of the rules being evaluated outside this one, outermost first. */
  callStack?: readonly string[];
  /** The budget of an enclosing evaluation (set by the `rule` operator). */
  shared?: Shared;
}

/** A shape problem found without evaluating: the validator reports it, the evaluator refuses to run on it. */
export interface ShapeIssue {
  code: 'limit' | 'invalid_definition';
  message: string;
  path: string;
  limit?: LogicLimit;
}

const has = Object.prototype.hasOwnProperty;
const fmt = (n: number) => n.toLocaleString('en-US');

export class CoerceError extends Error {
  readonly code: RuleEvalErrorCode;
  readonly limit: LogicLimit | undefined;
  constructor(code: RuleEvalErrorCode, message: string, limit?: LogicLimit) {
    super(message);
    this.code = code;
    this.limit = limit;
  }
}

const describeValue = (v: unknown) => (v === null || v === undefined ? 'nothing' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'a record' : typeof v);

/** A value of the declared type: numbers become Decs, dates are checked, lists and records are rebuilt (declared fields only). */
export function coerceValue(v: unknown, type: RuleType, limits: Limits): unknown {
  if (v === undefined || v === null) return null;
  if (type === 'number' || type === 'currency') {
    if (v instanceof Dec) return v;
    if (typeof v === 'number') {
      try {
        return Dec.from(v);
      } catch (e) {
        if (e instanceof DecError) throw new CoerceError(e.code === 'limit' ? 'limit' : 'type_mismatch', `Expected a ${type}: ${e.message}.`);
        throw e;
      }
    }
    throw new CoerceError('type_mismatch', `Expected a ${type}, got ${describeValue(v)}.`);
  }
  if (type === 'text') {
    if (typeof v !== 'string') throw new CoerceError('type_mismatch', `Expected a text, got ${describeValue(v)}.`);
    if (textOver(v, limits.textBytes)) throw new CoerceError('limit', `A text is longer than ${fmt(limits.textBytes)} bytes (textBytes).`, 'textBytes');
    return v;
  }
  if (type === 'boolean') {
    if (typeof v !== 'boolean') throw new CoerceError('type_mismatch', `Expected a boolean, got ${describeValue(v)}.`);
    return v;
  }
  if (type === 'date' || type === 'datetime') {
    if (typeof v !== 'string') throw new CoerceError('type_mismatch', `Expected a ${type}, got ${describeValue(v)}.`);
    try {
      if (type === 'date') parseDate(v);
      else parseInstant(v);
    } catch (e) {
      if (e instanceof DateArgError) throw new CoerceError('type_mismatch', e.message);
      throw e;
    }
    return v;
  }
  if ('list' in type) {
    if (!Array.isArray(v)) throw new CoerceError('type_mismatch', `Expected a list, got ${describeValue(v)}.`);
    if (v.length > limits.listItems) throw new CoerceError('limit', `A list has more than ${fmt(limits.listItems)} items (listItems).`, 'listItems');
    return v.map((e) => coerceValue(e, type.list, limits));
  }
  if (typeof v !== 'object' || Array.isArray(v) || v instanceof Dec) throw new CoerceError('type_mismatch', `Expected a record, got ${describeValue(v)}.`);
  const out: Record<string, unknown> = Object.create(null);
  for (const name of Object.keys(type.record)) {
    out[name] = has.call(v, name) ? coerceValue((v as Record<string, unknown>)[name], type.record[name], limits) : null;
  }
  return out;
}

/**
 * Why a value is not of the declared type (null when it is). Numbers may be Decs or JS numbers; dates are texts.
 * A text may be empty (null), for example a refund `reason`; every other type,
 * money above all, must be present.
 */
export function typeIssue(v: unknown, type: RuleType, path = ''): string | null {
  // The path is only needed to word a problem, so it is kept as segments and joined when one is found (a list of
  // thousands of elements would otherwise build a path string for each).
  return typeIssueAt(v, type, path, []);
}

const atOf = (base: string, segs: (string | number)[]) => {
  const p = base + segs.map((q) => `/${q}`).join('');
  return p === '' ? '' : ` at ${p}`;
};

function typeIssueAt(v: unknown, type: RuleType, base: string, segs: (string | number)[]): string | null {
  if (type === 'number' || type === 'currency') return isNumber(v) ? null : `Expected a ${type}${atOf(base, segs)}, got ${describeValue(v)}.`;
  if (type === 'text') return typeof v === 'string' || v === null || v === undefined ? null : `Expected a text${atOf(base, segs)}, got ${describeValue(v)}.`;
  if (type === 'boolean') return typeof v === 'boolean' ? null : `Expected a boolean${atOf(base, segs)}, got ${describeValue(v)}.`;
  if (type === 'date' || type === 'datetime') {
    if (typeof v !== 'string') return `Expected a ${type}${atOf(base, segs)}, got ${describeValue(v)}.`;
    try {
      if (type === 'date') parseDate(v);
      else parseInstant(v);
      return null;
    } catch {
      return `Expected a ${type}${atOf(base, segs)}, got "${v.length > 40 ? `${v.slice(0, 40)}…` : v}".`;
    }
  }
  if ('list' in type) {
    if (!Array.isArray(v)) return `Expected a list${atOf(base, segs)}, got ${describeValue(v)}.`;
    for (let i = 0; i < v.length; i++) {
      segs.push(i);
      const p = typeIssueAt(v[i], type.list, base, segs);
      segs.pop();
      if (p) return p;
    }
    return null;
  }
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v) || v instanceof Dec) return `Expected a record${atOf(base, segs)}, got ${describeValue(v)}.`;
  for (const name of Object.keys(type.record)) {
    segs.push(name);
    const p = typeIssueAt(has.call(v, name) ? (v as Record<string, unknown>)[name] : null, type.record[name], base, segs);
    segs.pop();
    if (p) return p;
  }
  return null;
}

/** The shape problems of a definition's body (row and line counts, cross-field consistency). */
export function shapeIssues(def: RuleDefinition): ShapeIssue[] {
  if (def.kind === 'decision_table') return tableShapeIssues(def.body, LOGIC_LIMITS);
  if (def.kind === 'term_list') return termListShapeIssues(def.body, LOGIC_LIMITS);
  return [];
}

/**
 * The shape issues of a body, worked out once per body object and limits: a rule called thousands of times in one
 * evaluation (a fan-out into a 1,000-row table) would otherwise walk every cell on each call, outside the ops budget.
 * Rule versions are immutable, so the body object of a loaded version does not change.
 */
const SHAPES = new WeakMap<object, { key: string; issues: ShapeIssue[] }>();
function bodyShape(def: RuleDefinition, limits: Limits): ShapeIssue[] {
  if (def.kind !== 'decision_table' && def.kind !== 'term_list') return [];
  const body = def.body as unknown;
  // The counts are in the key too, so a body edited in place (a draft in the browser) is not judged by its old shape.
  const len = (v: unknown) => (Array.isArray(v) ? v.length : -1);
  const b = (body ?? {}) as { rows?: unknown; inputs?: unknown; outputs?: unknown; lines?: unknown; brackets?: unknown; default?: unknown };
  const key = `${def.kind}|${limits.tableRows}|${limits.termLines}|${limits.nodes}|${len(b.rows)}|${len(b.inputs)}|${len(b.outputs)}|${len(b.lines)}|${len(b.brackets)}|${len(b.default)}`;
  const known = body !== null && typeof body === 'object' ? SHAPES.get(body) : undefined;
  if (known && known.key === key) return known.issues;
  const issues = def.kind === 'decision_table' ? tableShapeIssues(def.body, limits) : termListShapeIssues(def.body, limits);
  if (body !== null && typeof body === 'object') SHAPES.set(body, { key, issues });
  return issues;
}

export interface RawRun {
  trace: RuleTrace;
  /** The value with its Decs (POISON when the rule failed): what a calling rule uses, so no precision is lost. */
  raw: unknown;
}

/** `evaluateRule`, also returning the value before it was turned into JSON. */
export function runRuleRaw(rule: RuleVersionLike, input: Record<string, unknown>, opts: EvaluateRuleOptions): RawRun {
  const def = rule.definition;
  const params: Record<string, unknown> = Object.create(null);
  for (const [name, decl] of Object.entries(def.params ?? {})) params[name] = decl?.value;
  const key = rule.key;
  const s = openSession({
    mode: 'strict',
    params,
    asOf: opts.asOf,
    rules: opts.rules,
    limits: opts.limits,
    trace: opts.trace,
    callDepth: opts.callDepth,
    callStack: key === null ? opts.callStack : [...(opts.callStack ?? []), key],
    shared: opts.shared,
  });
  const trace: RuleTrace = {
    rule: { key, versionNo: rule.versionNo, kind: def.kind },
    asOf: opts.asOf ?? '',
    input: opts.trace ? (toPlain(input) as Record<string, unknown>) : input,
    value: null,
    errors: s.errors,
    nodes: s.recorder ? s.recorder.nodes : [],
    calls: s.calls,
  };
  const raw = s.guard(() => runBody(s, def, input, opts.asOf, trace));
  if (raw === POISON || s.errors.length > 0) {
    trace.value = null;
    return { trace, raw: POISON };
  }
  trace.value = s.finish(raw);
  if (s.errors.length > 0) return { trace, raw: POISON };
  return { trace, raw };
}

export function evaluateRule(rule: RuleVersionLike, input: Record<string, unknown>, opts: EvaluateRuleOptions): RuleTrace {
  return runRuleRaw(rule, input, opts).trace;
}

let lastGoodAsOf: string | undefined;

function runBody(s: Session, def: RuleDefinition, input: Record<string, unknown>, asOf: string | undefined, trace: RuleTrace): unknown {
  const fail = (code: RuleEvalErrorCode, message: string, path = '') => s.ctx.fail(code, message, path);
  try {
    if (asOf !== undefined && asOf !== lastGoodAsOf) {
      parseDate(asOf);
      lastGoodAsOf = asOf; // a server run passes the same date for every row
    }
  } catch {
    return fail('invalid_argument', `"${String(asOf)}" is not a date (YYYY-MM-DD).`);
  }
  if (def.kind === 'code') return fail('code_rule_call', 'A code rule runs through runRule, not as an expression.');
  if (def.kind !== 'expression' && def.kind !== 'decision_table' && def.kind !== 'term_list') {
    return fail('invalid_argument', `Unknown rule kind "${String((def as { kind: unknown }).kind)}".`);
  }
  // Shape first: a definition that was never validated (hostile row and line counts) is refused before it costs anything.
  const issues = bodyShape(def, s.limits);
  if (issues.length > 0) {
    for (const i of issues) s.ctx.fail(i.code === 'limit' ? 'limit' : 'invalid_argument', i.message, i.path, i.limit);
    return POISON;
  }
  // 1 and 2: defaults, required inputs, coercion. Only declared inputs reach the body.
  const data = bindInputs(s, def, input);
  if (data === null) return POISON;
  // 3: the body, in strict mode.
  let raw: unknown;
  if (def.kind === 'expression') raw = evalExpression(s, def.body, data);
  else if (def.kind === 'decision_table') raw = evalDecisionTable(s, def.body, data, trace);
  else {
    const r = evalTermList(s, def.body, data, trace);
    // The shorthand output `currency` (or `number`) takes the total (Open point 18).
    raw = r === POISON ? POISON : def.output.type === 'currency' || def.output.type === 'number' ? (r as { total: unknown }).total : r;
  }
  if (raw === POISON || s.stopped) return POISON;
  // 4: the output type.
  const issue = typeIssue(raw, def.output.type);
  if (issue) return fail('output_type', issue);
  return raw;
}

/** Names a `var` path never reads (paths.ts): an input of this name could never be used (the schema refuses it too). */
const RESERVED_INPUT_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Defaults, required inputs and coercion (steps 1 and 2 of an evaluation): the declared inputs as Decs and plain values,
 * or null once an error has been recorded. Code rules (Task 13) use it too.
 */
export function bindInputs(s: Session, def: RuleDefinition, input: Record<string, unknown>): Record<string, unknown> | null {
  const fail = (code: RuleEvalErrorCode, message: string, path = '') => s.ctx.fail(code, message, path);
  const data: Record<string, unknown> = Object.create(null);
  let bad = false;
  for (const name of Object.keys(def.inputs ?? {})) {
    const decl = def.inputs[name];
    const pathOf = () => `/inputs/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`;
    if (RESERVED_INPUT_NAMES.has(name)) {
      // A var path never reads this name, so the input would be read as empty (spec fix: refused, not lost).
      fail('invalid_argument', `The input name "${name}" is reserved; choose another.`, pathOf());
      bad = true;
      continue;
    }
    let v: unknown = has.call(input, name) ? input[name] : undefined;
    if (v === undefined || v === null) {
      if (decl.default !== undefined && decl.default !== null) v = decl.default;
      else if (decl.required) {
        fail('missing_input', `Missing required input "${name}".`, pathOf());
        bad = true;
        continue;
      } else {
        data[name] = null;
        continue;
      }
    }
    try {
      data[name] = coerceValue(v, decl.type, s.limits);
    } catch (e) {
      if (!(e instanceof CoerceError)) throw e;
      s.ctx.fail(e.code, `Input "${name}": ${e.message}`, pathOf(), e.limit);
      bad = true;
    }
  }
  return bad ? null : data;
}
