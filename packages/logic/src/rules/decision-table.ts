// Decision tables (spec §5.3). Evaluation shares the rule's session, so every cell test, input and output expression
// counts against the same limits, operation budget and trace as the rest of the rule. `checkTable` is the publish check:
// unreachable rows and gaps.
import type { DecisionTableBody, Problem, RuleTrace } from '@wb/types';
import { Dec } from '../decimal.ts';
import type { Session } from '../eval/evaluate.ts';
import type { Limits } from '../eval/limits.ts';
import { POISON, toText, truthy } from '../eval/values.ts';
import type { ShapeIssue } from './evaluate-rule.ts';

const has = Object.prototype.hasOwnProperty;
/** Output names that would reach the prototype chain: a result drops such a key, so a table may not declare one. */
const RESERVED_OUTPUT_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const pointer = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');
const CELL_OPS: Readonly<Record<string, number>> = Object.freeze({ '==': 1, '!=': 1, '<': 1, '<=': 1, '>': 1, '>=': 1, between: 2, in: 1, empty: 0 });

/** No default: absent, null or an empty list (the way a collect table says "no default row"; spec §5.3 "has no default"). */
export const hasNoDefault = (d: unknown): boolean => d === null || d === undefined || (Array.isArray(d) && d.length === 0);

/** Row and column counts, the cell shapes and the cross-field consistency the schema cannot see (row tests vs inputs). */
export function tableShapeIssues(body: DecisionTableBody, limits: Limits): ShapeIssue[] {
  const bad = (message: string, path: string): ShapeIssue => ({ code: 'invalid_definition', message, path });
  if (body === null || typeof body !== 'object' || !Array.isArray(body.rows) || !Array.isArray(body.inputs) || !Array.isArray(body.outputs)) {
    return [bad('A decision table needs inputs, outputs and rows.', '')];
  }
  if (body.rows.length > limits.tableRows) {
    return [{ code: 'limit', limit: 'tableRows', message: `The table has ${body.rows.length.toLocaleString('en-US')} rows; the limit is ${limits.tableRows.toLocaleString('en-US')} (tableRows).`, path: '/rows' }];
  }
  if (body.inputs.length > limits.nodes || body.outputs.length > limits.nodes) {
    return [{ code: 'limit', limit: 'nodes', message: `The table has more than ${limits.nodes.toLocaleString('en-US')} columns (nodes).`, path: '' }];
  }
  const out: ShapeIssue[] = [];
  if (body.hitPolicy !== 'first' && body.hitPolicy !== 'collect') out.push(bad('The hit policy must be "first" or "collect".', '/hitPolicy'));
  if (body.outputs.length === 0) out.push(bad('A decision table needs at least one output.', '/outputs'));
  for (const [list, label] of [[body.inputs, 'inputs'], [body.outputs, 'outputs']] as const) {
    const names = new Set<string>();
    list.forEach((c, i) => {
      const name = (c as { name?: unknown } | null)?.name;
      if (label === 'outputs' && typeof name === 'string' && RESERVED_OUTPUT_NAMES.has(name)) {
        out.push(bad(`The output name "${name}" is reserved; choose another.`, `/outputs/${i}/name`));
        return;
      }
      if (typeof name !== 'string' || names.has(name)) out.push(bad(`The ${label} of a table need different names; "${String(name)}" is repeated.`, `/${label}/${i}/name`));
      else names.add(name);
    });
  }
  if (!hasNoDefault(body.default) && (!Array.isArray(body.default) || body.default.length !== body.outputs.length)) {
    out.push(bad(`The default needs ${body.outputs.length} value${body.outputs.length === 1 ? '' : 's'}, one per output.`, '/default'));
  }
  body.rows.forEach((row, r) => {
    const tests = (row as { tests?: unknown } | null)?.tests;
    const outputs = (row as { outputs?: unknown } | null)?.outputs;
    if (!Array.isArray(tests) || tests.length !== body.inputs.length) {
      out.push(bad(`Row ${r + 1} has ${Array.isArray(tests) ? tests.length : 0} tests but the table has ${body.inputs.length} inputs.`, `/rows/${r}/tests`));
    } else {
      tests.forEach((cell, c) => {
        if (cell === null) return;
        const keys = cell !== null && typeof cell === 'object' && !Array.isArray(cell) ? Object.keys(cell) : [];
        const arity = keys.length === 1 && has.call(CELL_OPS, keys[0]) ? CELL_OPS[keys[0]] : undefined;
        const args = arity === undefined ? undefined : (cell as Record<string, unknown>)[keys[0]];
        if (arity === undefined || !Array.isArray(args) || args.length !== arity) {
          out.push(bad(`Row ${r + 1}, column ${c + 1}: not a valid test.`, `/rows/${r}/tests/${c}`));
        }
      });
    }
    if (!Array.isArray(outputs) || outputs.length !== body.outputs.length) {
      out.push(bad(`Row ${r + 1} has ${Array.isArray(outputs) ? outputs.length : 0} outputs but the table has ${body.outputs.length}.`, `/rows/${r}/outputs`));
    }
  });
  return out;
}

const v = (name: string) => ({ var: name });
/** A cell test as an expression over `a` (the column's input) and `b` (its operand): the evaluator's own operators decide. */
const SYNTH: Readonly<Record<string, unknown>> = Object.freeze({
  '==': { '==': [v('a'), v('b')] },
  '!=': { '!=': [v('a'), v('b')] },
  '<': { '<': [v('a'), v('b')] },
  '<=': { '<=': [v('a'), v('b')] },
  '>': { '>': [v('a'), v('b')] },
  '>=': { '>=': [v('a'), v('b')] },
  between: { '<=': [v('lo'), v('a'), v('hi')] },
  in: { in: [v('a'), v('b')] },
});

const isEmptyValue = (x: unknown) => x === null || x === undefined || x === '';

/** One cell against the column's input value: true, false, or POISON (an error is recorded). */
function testCell(s: Session, cell: unknown, input: unknown, data: unknown, path: string): boolean | typeof POISON {
  if (cell === null || cell === undefined) return true; // any
  const op = Object.keys(cell as object)[0];
  const args = (cell as Record<string, unknown[]>)[op];
  if (op === 'empty') return isEmptyValue(input);
  const xs: unknown[] = [];
  let bad = false;
  for (let j = 0; j < args.length; j++) {
    const x = s.run(args[j], data, `${path}/${pointer(op)}/${j}`);
    if (x === POISON) bad = true;
    xs.push(x);
  }
  if (bad || s.stopped) return POISON;
  if (op === 'in' && !Array.isArray(xs[0])) return s.ctx.fail('type_mismatch', '"in" needs a list of values.', `${path}/${pointer(op)}/0`);
  const scope: Record<string, unknown> = Object.create(null);
  scope.a = input;
  if (op === 'between') {
    scope.lo = xs[0];
    scope.hi = xs[1];
  } else scope.b = xs[0];
  const r = s.ctx.ev(SYNTH[op], scope, path, true);
  return r === POISON ? POISON : truthy(r);
}

/** The outputs of one row (or the default) as a value: the single output, or a record by output name. */
function outputsOf(s: Session, body: DecisionTableBody, cells: unknown[], data: unknown, base: string): unknown {
  const vals: unknown[] = [];
  let bad = false;
  for (let o = 0; o < cells.length; o++) {
    const x = s.run(cells[o], data, `${base}/${o}`);
    if (x === POISON) bad = true;
    vals.push(x);
  }
  if (bad || s.stopped) return POISON;
  if (vals.length === 1) return vals[0];
  const rec: Record<string, unknown> = Object.create(null);
  body.outputs.forEach((out, o) => {
    rec[out.name] = vals[o];
  });
  return rec;
}

/** The value of the table, with Decs as they are, or POISON. Fills `trace.table`. */
export function evalDecisionTable(s: Session, body: DecisionTableBody, data: unknown, trace: RuleTrace): unknown {
  const ctx = s.ctx;
  const matched: number[] = [];
  trace.table = { matched, usedDefault: false };
  // Each input once.
  const inputs: unknown[] = [];
  let bad = false;
  for (let i = 0; i < body.inputs.length; i++) {
    const x = s.run(body.inputs[i].expr, data, `/inputs/${i}/expr`);
    if (x === POISON) bad = true;
    inputs.push(x);
  }
  if (bad || s.stopped) return POISON;
  const results: unknown[] = [];
  let bytes = 2; // the JSON size of `results` so far (weighing the list itself would be memoised while it grows)
  for (let r = 0; r < body.rows.length; r++) {
    const row = body.rows[r];
    const rowPath = `/rows/${r}`;
    ctx.tick(1, rowPath);
    let all = true;
    for (let c = 0; c < inputs.length; c++) {
      const t = testCell(s, row.tests[c], inputs[c], data, `${rowPath}/tests/${c}`);
      if (t === POISON) return POISON;
      if (!t) {
        all = false;
        break;
      }
    }
    if (!all) continue;
    matched.push(r);
    const out = outputsOf(s, body, row.outputs, data, `${rowPath}/outputs`);
    if (out === POISON) return POISON;
    if (body.hitPolicy === 'first') return out;
    results.push(out);
    const w = ctx.weigh(out);
    bytes += w + 1;
    if (bytes > s.limits.outputBytes) ctx.stop('outputBytes', `A value is larger than ${s.limits.outputBytes.toLocaleString('en-US')} bytes (outputBytes).`, rowPath);
    ctx.tick(Math.floor(w / 128), rowPath);
  }
  if (matched.length > 0) return results;
  if (!hasNoDefault(body.default)) {
    trace.table.usedDefault = true;
    const out = outputsOf(s, body, body.default as unknown[], data, '/default');
    if (out === POISON) return POISON;
    return body.hitPolicy === 'first' ? out : [out];
  }
  return ctx.fail('no_match', 'No row of the table matches, and there is no default.', '/rows');
}

// ---- publish checks ----------------------------------------------------------------------------------------------

type Scalar = Dec | string | boolean | null;
type Bound = { v: Dec | string; inc: boolean } | null;
type Region =
  | { k: 'any' }
  | { k: 'none' }
  | { k: 'empty' }
  | { k: 'set'; vals: Scalar[] }
  | { k: 'notset'; vals: Scalar[] }
  | { k: 'interval'; lo: Bound; hi: Bound };

const decOrNull = (x: number): Dec | null => {
  try {
    return Dec.from(x);
  } catch {
    return null;
  }
};

/** A cell operand that is a constant within a version: a literal, or a param (params are fixed per version). */
function constOf(x: unknown, params: Record<string, unknown>): { value: Scalar | Scalar[] } | undefined {
  if (x === null || x === undefined) return { value: null };
  if (typeof x === 'number') {
    const d = decOrNull(x);
    return d ? { value: d } : undefined;
  }
  if (typeof x === 'string' || typeof x === 'boolean') return { value: x };
  if (Array.isArray(x)) {
    const vals: Scalar[] = [];
    for (const e of x) {
      const c = constOf(e, params);
      if (c === undefined || Array.isArray(c.value)) return undefined;
      vals.push(c.value);
    }
    return { value: vals };
  }
  if (typeof x === 'object') {
    const keys = Object.keys(x);
    if (keys.length === 1 && keys[0] === 'param') {
      const raw = (x as Record<string, unknown>).param;
      const name = Array.isArray(raw) ? raw[0] : raw;
      if (typeof name === 'string' && has.call(params, name)) return constOf(params[name], params);
    }
  }
  return undefined;
}

/**
 * A bound the check can order exactly as the evaluator does. A numeric-looking text is not one: the evaluator compares
 * two numeric texts as numbers ("10" > "9") but a numeric text and another text as text, an order the check cannot follow.
 */
const NUMERIC_TEXT = /^-?\d+(\.\d+)?$/;
const orderable = (x: Scalar | Scalar[] | undefined): x is Dec | string => x instanceof Dec || (typeof x === 'string' && !NUMERIC_TEXT.test(x));

function cmp(a: Scalar, b: Scalar): number | undefined {
  if (a instanceof Dec && b instanceof Dec) return a.cmp(b);
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return undefined;
}
/**
 * Equal as the evaluator's `==`, `!=` and `in` see it (`looseEq`): two scalars are equal when their texts are, so
 * `true` equals "true" and (in `in`, which does not refuse mixed types) 5 equals "5". Empty equals only empty.
 */
const eq = (a: Scalar, b: Scalar): boolean => {
  if (a instanceof Dec && b instanceof Dec) return a.eq(b);
  if (a === null || b === null) return a === b;
  return toText(a) === toText(b);
};
const emptyScalar = (a: Scalar) => a === null || a === '';

function regionOf(cell: unknown, params: Record<string, unknown>): Region | undefined {
  if (cell === null || cell === undefined) return { k: 'any' };
  if (typeof cell !== 'object') return undefined;
  const op = Object.keys(cell)[0];
  const args = (cell as Record<string, unknown[]>)[op];
  if (!Array.isArray(args)) return undefined;
  if (op === 'empty') return { k: 'empty' };
  const xs = args.map((a) => constOf(a, params));
  if (xs.some((x) => x === undefined)) return undefined;
  const x0 = xs[0]!.value;
  switch (op) {
    case '==':
      return Array.isArray(x0) ? undefined : { k: 'set', vals: [x0] };
    case '!=':
      return Array.isArray(x0) ? undefined : { k: 'notset', vals: [x0] };
    case 'in':
      return Array.isArray(x0) ? { k: 'set', vals: x0 } : undefined;
    case '<':
    case '<=':
      return orderable(x0) ? { k: 'interval', lo: null, hi: { v: x0, inc: op === '<=' } } : undefined;
    case '>':
    case '>=':
      return orderable(x0) ? { k: 'interval', lo: { v: x0, inc: op === '>=' }, hi: null } : undefined;
    case 'between': {
      const x1 = xs[1]!.value;
      if (!orderable(x0) || !orderable(x1)) return undefined;
      const c = cmp(x0, x1);
      if (c === undefined) return undefined;
      return c > 0 ? { k: 'none' } : { k: 'interval', lo: { v: x0, inc: true }, hi: { v: x1, inc: true } };
    }
    default:
      return undefined;
  }
}

function inInterval(x: Scalar, lo: Bound, hi: Bound): boolean {
  if (x === null || typeof x === 'boolean') return false;
  if (lo) {
    const c = cmp(x, lo.v);
    if (c === undefined || c < 0 || (c === 0 && !lo.inc)) return false;
  }
  if (hi) {
    const c = cmp(x, hi.v);
    if (c === undefined || c > 0 || (c === 0 && !hi.inc)) return false;
  }
  return true;
}

function regionMatches(r: Region, x: Scalar): boolean {
  switch (r.k) {
    case 'any': return true;
    case 'none': return false;
    case 'empty': return emptyScalar(x);
    case 'set': return r.vals.some((y) => eq(x, y));
    case 'notset': return !r.vals.some((y) => eq(x, y));
    case 'interval': return inInterval(x, r.lo, r.hi);
  }
}

/** Does every input matching `b` also match `a`? Conservative: false when unsure. */
function covers(a: Region, b: Region): boolean {
  if (a.k === 'any' || b.k === 'none') return true;
  if (a.k === 'none') return false;
  if (b.k === 'any') return false;
  if (a.k === 'empty') return b.k === 'empty' || (b.k === 'set' && b.vals.every(emptyScalar));
  if (b.k === 'empty') {
    if (a.k === 'set') return a.vals.some((y) => y === null) && a.vals.some((y) => y === '');
    if (a.k === 'notset') return !a.vals.some(emptyScalar);
    return false;
  }
  if (a.k === 'set') {
    if (b.k === 'set') return b.vals.every((y) => a.vals.some((z) => eq(y, z)));
    if (b.k === 'interval') return !!b.lo && !!b.hi && b.lo.inc && b.hi.inc && cmp(b.lo.v, b.hi.v) === 0 && a.vals.some((z) => eq(b.lo!.v, z));
    return false;
  }
  if (a.k === 'notset') {
    if (b.k === 'set') return b.vals.every((y) => !a.vals.some((z) => eq(y, z)));
    if (b.k === 'notset') return a.vals.every((z) => b.vals.some((y) => eq(y, z)));
    return !a.vals.some((z) => inInterval(z, b.lo, b.hi));
  }
  // a is an interval
  if (b.k === 'set') return b.vals.every((y) => inInterval(y, a.lo, a.hi));
  if (b.k !== 'interval') return false;
  if (a.lo) {
    if (!b.lo) return false;
    const c = cmp(b.lo.v, a.lo.v);
    if (c === undefined || c < 0 || (c === 0 && b.lo.inc && !a.lo.inc)) return false;
  }
  if (a.hi) {
    if (!b.hi) return false;
    const c = cmp(b.hi.v, a.hi.v);
    if (c === undefined || c > 0 || (c === 0 && b.hi.inc && !a.hi.inc)) return false;
  }
  return true;
}

const COMBINATIONS = 10_000;
const TEST_BUDGET = 2_000_000;

const show = (x: Scalar): string => (x === null ? 'empty' : x instanceof Dec ? x.toString() : typeof x === 'string' ? JSON.stringify(x) : String(x));

interface Candidate {
  value: Scalar;
  label: string;
}

/** What the validator knows of a column's values: their kind (from the input's type) and whether it can be empty. */
export interface TableColumnInfo {
  kind?: 'number' | 'text' | 'date' | 'boolean';
  nullable?: boolean;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const shiftDate = (d: string, days: number): string | null => {
  const m = DATE.exec(d);
  if (!m) return null;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  const y = t.getUTCFullYear();
  if (y < 1 || y > 9999) return null;
  return `${String(y).padStart(4, '0')}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
};

/**
 * The values worth trying for a column: every threshold, just below and above it, between neighbours, and the odd ones.
 * Only values of the column's kind are tried (a number column is never `true`), and empty only when the column can be
 * empty. Without `info`, the kind is that of the thresholds when they agree, and empty is tried when a cell tests for it.
 */
function candidatesOf(regions: Region[], info: TableColumnInfo | undefined): Candidate[] {
  const nums: Dec[] = [];
  const texts = new Set<string>();
  let bools = false;
  let mentionsEmpty = false;
  const add = (x: Scalar) => {
    if (x instanceof Dec) nums.push(x);
    else if (typeof x === 'string') texts.add(x);
    else if (typeof x === 'boolean') bools = true;
    else mentionsEmpty = true;
  };
  for (const r of regions) {
    if (r.k === 'set' || r.k === 'notset') r.vals.forEach(add);
    else if (r.k === 'interval') {
      if (r.lo) add(r.lo.v);
      if (r.hi) add(r.hi.v);
    } else if (r.k === 'empty') mentionsEmpty = true;
  }
  const kinds = (nums.length > 0 ? 1 : 0) + (texts.size > 0 ? 1 : 0) + (bools ? 1 : 0);
  const kind = info?.kind ?? (kinds !== 1 ? undefined : nums.length > 0 ? 'number' : texts.size > 0 ? 'text' : 'boolean');
  const nullable = (info?.nullable ?? false) || mentionsEmpty;
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const push = (value: Scalar, label: string) => {
    const key = value === null ? 'n' : value instanceof Dec ? `d${value.toString()}` : `${typeof value}${String(value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ value, label });
  };
  if ((kind === undefined || kind === 'number') && nums.length > 0) {
    nums.sort((a, b) => a.cmp(b));
    const scale = Math.min(6, nums.reduce((m, n) => Math.max(m, (n.toString().split('.')[1] ?? '').length), 0));
    const step = Dec.ONE.div(Dec.from(10 ** scale));
    nums.forEach((n, i) => {
      push(n.sub(step), `just below ${n.toString()}`);
      push(n, n.toString());
      push(n.add(step), `just above ${n.toString()}`);
      if (i + 1 < nums.length) push(n.add(nums[i + 1]).div(Dec.from(2)), `between ${n.toString()} and ${nums[i + 1].toString()}`);
    });
  } else if (kind === 'number') push(Dec.ZERO, 'any number');
  if (kind === 'date') {
    // A date column steps by a day: there is no date between 2026-01-01 and 2026-01-02.
    for (const t of [...texts].sort()) {
      const below = shiftDate(t, -1);
      const above = shiftDate(t, 1);
      if (below !== null) push(below, show(below));
      push(t, show(t));
      if (above !== null) push(above, show(above));
    }
    if (texts.size === 0) push('2000-01-01', 'any date');
  } else if (kind === undefined || kind === 'text') {
    // Texts: each threshold, just above it (t + U+0000 sorts right after t, so it falls between t and the next one),
    // below every threshold, and the empty text.
    for (const t of [...texts].sort()) {
      push(t, show(t));
      push(`${t}\u0000`, `just above ${show(t)}`);
    }
    if (texts.size > 0 || kind === 'text') {
      push('\u0000', 'below every threshold');
      if (kind === 'text') push('', 'the empty text');
    }
  }
  if (kind === undefined || kind === 'boolean') {
    push(true, 'true');
    push(false, 'false');
  }
  if (nullable || kind === undefined) push(null, 'empty');
  return out;
}

const decimalParams = (params: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = Object.create(null);
  for (const k of Object.keys(params)) {
    const p = params[k];
    out[k] = p !== null && typeof p === 'object' && 'type' in p && 'value' in p ? (p as { value: unknown }).value : p;
  }
  return out;
};

/**
 * The publish checks of a decision table. An **unreachable** row (first-match: an earlier row covers it in every column;
 * a cell with a non-constant operand never covers) is an error; a **gap** (an input that matches no row while there is no
 * default) is a warning with an example. When the search for gaps cannot be complete (an operand that is not a constant,
 * or more combinations than it may try), the warning `table_gap_unchecked` says so. `params` is `{name: value}` or the
 * stored `{name: {type, value}}`; `columns` (by input column) narrows the values tried to those the column can hold.
 */
export function checkTable(body: DecisionTableBody, params: Record<string, unknown>, columns?: readonly (TableColumnInfo | undefined)[]): Problem[] {
  const problems: Problem[] = [];
  if (!Array.isArray(body.rows) || !Array.isArray(body.inputs)) return problems;
  const consts = decimalParams(params ?? {});
  const rows = body.rows;
  if (rows.length > 1000) return problems; // the limit problem is reported by the shape check; this walk is quadratic
  const nIn = body.inputs.length;
  const regions: (Region | undefined)[][] = rows.map((row) => Array.from({ length: nIn }, (_, c) => regionOf(row?.tests?.[c], consts)));
  if (body.hitPolicy === 'first') {
    for (let j = 1; j < rows.length; j++) {
      for (let i = 0; i < j; i++) {
        let all = true;
        for (let c = 0; c < nIn && all; c++) {
          const a = regions[i][c];
          const b = regions[j][c];
          all = a !== undefined && (a.k === 'any' || (b !== undefined && covers(a, b)));
        }
        if (all) {
          problems.push({ level: 'error', code: 'unreachable_row', message: `Row ${j + 1} can never be reached: row ${i + 1} already matches everything it matches.`, path: `/rows/${j}` });
          break;
        }
      }
    }
  }
  if (!hasNoDefault(body.default)) return problems;
  if (rows.length === 0) {
    problems.push({ level: 'warning', code: 'table_gap', message: 'The table has no rows and no default, so no input matches.', path: '/rows' });
    return problems;
  }
  const unchecked = (why: string) => {
    problems.push({ level: 'warning', code: 'table_gap_unchecked', message: `Not every input could be checked for a gap (${why}), and there is no default.`, path: '/rows' });
    return problems;
  };
  const dynamic = regions.findIndex((r) => r.some((x) => x === undefined));
  if (dynamic >= 0) return unchecked(`row ${dynamic + 1} compares with a value worked out at run time`);
  const cols: Candidate[][] = [];
  for (let c = 0; c < nIn; c++) cols.push(candidatesOf(regions.map((r) => r[c]!), columns?.[c]));
  if (cols.reduce((n, cs) => n + cs.length * rows.length, 0) > TEST_BUDGET) return unchecked('the table is too large');
  // matches[c][k][r]: does row r accept candidate k of column c?
  const matches = cols.map((cs, c) => cs.map((cand) => Uint8Array.from(regions, (r) => (regionMatches(r[c]!, cand.value) ? 1 : 0))));
  const idx = new Array<number>(nIn).fill(0);
  for (let n = 0; n < COMBINATIONS; n++) {
    let hit = false;
    for (let r = 0; r < rows.length && !hit; r++) {
      let ok = true;
      for (let c = 0; c < nIn && ok; c++) ok = matches[c][idx[c]][r] === 1;
      hit = ok;
    }
    if (!hit) {
      const example = idx.map((k, c) => `${body.inputs[c].name} = ${show(cols[c][k].value)}${cols[c][k].label === show(cols[c][k].value) ? '' : ` (${cols[c][k].label})`}`).join(', ');
      problems.push({ level: 'warning', code: 'table_gap', message: `No row matches ${example}, and there is no default.`, path: '/rows' });
      return problems;
    }
    let c = nIn - 1;
    while (c >= 0 && ++idx[c] >= cols[c].length) idx[c--] = 0;
    if (c < 0) return problems; // every combination tried
  }
  return unchecked(`more than ${COMBINATIONS.toLocaleString('en-US')} combinations of values`);
}
