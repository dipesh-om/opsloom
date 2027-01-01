// The 26 operators of @wb/forms/logic (spec §4.1), with today's legacy meaning and exact decimals.
import { Dec } from '../decimal.ts';
import { POISON, textCost, compare, looseEq, numOf, toNum, toText, truthy, type Call, type OpImpl } from './values.ts';

const isEmpty = (v: unknown) => v === null || v === undefined;

const variable: OpImpl = (k) => {
  const pathVal = k.arg(0);
  if (pathVal === POISON) return POISON;
  const pathText = isEmpty(pathVal) ? '' : String(pathVal);
  const trimmed = pathText.trim();
  if ((trimmed === 'as_of' || (trimmed.charCodeAt(0) === 36 && trimmed.replace(/^\$\./, '') === 'as_of')) && isEmpty(k.c.resolve(k.data, 'as_of'))) {
    if (k.c.asOf !== undefined) return k.c.asOf;
    // The evaluation date is always available to a rule; strict mode never reads it as a silent empty.
    if (k.c.mode === 'strict' && !k.scoped && k.args.length < 2) return k.c.fail('missing_input', 'Missing the evaluation date "as_of".', k.path);
  }
  const strict = k.c.input(k.path, pathText, k.data, k.scoped, k.args.length > 1);
  if (strict !== undefined) return strict;
  const v = k.c.resolve(k.data, pathText, (n) => k.tick(Math.floor(n / 128)));
  if (isEmpty(v)) {
    // The default is returned raw, not re-evaluated (as in the SQL `coalesce(args -> 1, 'null')`).
    return k.args.length > 1 ? k.args[1] : null;
  }
  return v;
};

const eq = (negate: boolean): OpImpl => (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  if (k.c.mismatch(v[0], v[1], k.path, false)) return POISON;
  k.charge(v[0], v[1]); // deep equality copies both sides to JSON
  return looseEq(v[0], v[1]) !== negate;
};

const cmp = (test: (c: number) => boolean, between = false): OpImpl => (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  const pair = (a: unknown, b: unknown): boolean | typeof POISON => {
    if (k.c.mismatch(a, b, k.path, true)) return POISON;
    k.charge(a, b); // compared as text
    const c = compare(a, b);
    return c === null ? false : test(c);
  };
  const first = pair(v[0], v[1]);
  // json-logic-js "between": `{"<=": [a, x, b]}` is a <= x <= b, in both modes (compat-notes.md item 10).
  if (between && v.length === 3 && first === true) return pair(v[1], v[2]);
  return first;
};

const and: OpImpl = (k) => {
  let v: unknown = true;
  for (let i = 0; i < k.args.length; i++) {
    v = k.arg(i);
    if (v === POISON || !truthy(v)) return v;
  }
  return v;
};
const or: OpImpl = (k) => {
  let v: unknown = false;
  for (let i = 0; i < k.args.length; i++) {
    v = k.arg(i);
    if (v === POISON || truthy(v)) return v;
  }
  return v;
};
const not: OpImpl = (k) => {
  const v = k.arg(0);
  return v === POISON ? POISON : !truthy(v);
};
const notNot: OpImpl = (k) => {
  const v = k.arg(0);
  return v === POISON ? POISON : truthy(v);
};

const inOp: OpImpl = (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  const [a, b] = [v[0], v[1]];
  k.charge(b);
  if (Array.isArray(b)) {
    // each element is compared with `a`, which is copied each time
    const each = Math.floor(k.c.weigh(a) / 128);
    if (each > 0) k.tick(Math.min(each * b.length, Number.MAX_SAFE_INTEGER));
    return b.some((e) => looseEq(e, a));
  }
  k.charge(a);
  return (toText(b) ?? '').includes(toText(a) ?? '');
};

export const ifOp: OpImpl = (k) => {
  let i = 0;
  while (i + 1 < k.args.length) {
    const c = k.arg(i);
    if (c === POISON) return POISON;
    if (truthy(c)) return k.arg(i + 1);
    i += 2;
  }
  return i < k.args.length ? k.arg(i) : null;
};

/** Strict mode: `+`, `-` and `*` need operands (validation reports it too); legacy keeps today's empty. */
const malformed = (k: Call, ok: boolean): typeof POISON | undefined =>
  k.c.mode === 'strict' && !ok ? k.c.fail('invalid_argument', `"${k.op}" needs ${k.op === '-' ? 'one or two operands' : 'at least one operand'}.`, k.path) : undefined;

const sumProduct = (isSum: boolean): OpImpl => (k) => {
  const bad = malformed(k, k.args.length > 0);
  if (bad) return bad;
  if (k.args.length === 0) return null;
  const v = k.all();
  if (v === POISON) return POISON;
  let acc = isSum ? Dec.ZERO : Dec.ONE;
  for (const a of v) {
    const x = k.c.num(a, k.path);
    if (x === null) return k.c.bad();
    acc = isSum ? acc.add(x) : acc.mul(x);
  }
  return acc;
};

const minus: OpImpl = (k) => {
  const bad = malformed(k, k.args.length >= 1 && k.args.length <= 2);
  if (bad) return bad;
  const v = k.all();
  if (v === POISON) return POISON;
  const x = k.c.num(v[0], k.path);
  if (k.args.length === 1) return x === null ? k.c.bad() : x.neg();
  const y = k.c.num(v[1], k.path);
  return x === null || y === null ? k.c.bad() : x.sub(y);
};

const divMod = (isDiv: boolean): OpImpl => (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  const x = k.c.num(v[0], k.path);
  const y = k.c.num(v[1], k.path);
  if (x === null || y === null) return k.c.bad();
  if (y.isZero()) return k.c.divZero(k.path);
  return isDiv ? x.div(y) : x.mod(y);
};

const minMax = (isMin: boolean): OpImpl => (k) => {
  if (k.args.length === 0) return null;
  const v = k.all();
  if (v === POISON) return POISON;
  let acc: Dec | null = null;
  for (const a of v) {
    const x = k.c.num(a, k.path);
    if (x === null) return k.c.bad();
    acc = acc === null ? x : (isMin ? x.cmp(acc) < 0 : x.cmp(acc) > 0) ? x : acc;
  }
  return acc;
};

/**
 * The places operand (argument i) of round, floor and ceil. Legacy: as forms (anything that is not a number is 0).
 * Strict: absent is 0; present, it must be a whole number (a missing or text places would silently round to 0 places).
 */
export function placesOf(k: Call, v: unknown[], i: number): number | typeof POISON {
  if (k.c.mode !== 'strict') {
    const p = toNum(v[i]);
    return p === null ? 0 : numOf(p);
  }
  if (k.args.length <= i) return 0;
  const p = k.c.num(v[i], k.sub(i));
  if (p === null) return POISON;
  const n = numOf(p);
  if (!Number.isInteger(n)) return k.c.fail('invalid_argument', `${k.op} needs whole decimal places.`, k.sub(i));
  return n;
}

const round: OpImpl = (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  const x = k.c.num(v[0], k.path);
  if (x === null) return k.c.bad();
  const p = placesOf(k, v, 1);
  return p === POISON ? POISON : x.round(p);
};

/** A substr position (argument i): legacy as forms (not a number is null); strict needs a number. */
function positionOf(k: Call, v: unknown[], i: number): number | null | typeof POISON {
  if (k.c.mode === 'strict' && k.args.length > i) {
    const n = k.c.num(v[i], k.sub(i));
    return n === null ? POISON : numOf(n);
  }
  const n = toNum(v[i]);
  return n === null ? null : numOf(n);
}

const cat: OpImpl = (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  for (const a of v) if (a !== null && typeof a === 'object') k.charge(a); // a list or record is copied to JSON
  const out = v.map((a) => toText(a) ?? '').join('');
  k.tick(textCost(out)); // copying a long text is work
  return out;
};

// Code points, like Postgres substr on text. A negative start counts from the end; a negative length drops that many
// characters from the end.
const substr: OpImpl = (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  k.charge(v[0]); // the whole text is walked, however little is kept
  const chars = Array.from(toText(v[0]) ?? '');
  const s = positionOf(k, v, 1);
  const l = k.args.length > 2 ? positionOf(k, v, 2) : null;
  if (s === POISON || l === POISON) return POISON;
  let st = Math.trunc(s === null ? 0 : s);
  if (st < 0) st = Math.max(chars.length + st, 0);
  let rest = chars.slice(Math.min(st, chars.length));
  if (k.args.length > 2) {
    if (l !== null) {
      const ln = Math.trunc(l);
      rest = ln < 0 ? rest.slice(0, Math.max(rest.length + ln, 0)) : rest.slice(0, ln);
    }
  }
  const out = rest.join('');
  k.tick(textCost(out));
  return out;
};

const length: OpImpl = (k) => {
  const v = k.arg(0);
  if (v === POISON) return POISON;
  if (Array.isArray(v)) return v.length;
  if (isEmpty(v)) return 0;
  if (typeof v === 'object' && !(v instanceof Dec)) return Object.keys(v as object).length;
  k.charge(v); // counting code points walks the text
  return Array.from(toText(v) ?? '').length;
};

export const FORMS_OPS: ReadonlyMap<string, OpImpl> = new Map<string, OpImpl>([
  ['var', variable],
  ['==', eq(false)],
  ['===', eq(false)],
  ['!=', eq(true)],
  ['!==', eq(true)],
  ['>', cmp((c) => c > 0)],
  ['>=', cmp((c) => c >= 0)],
  ['<', cmp((c) => c < 0, true)],
  ['<=', cmp((c) => c <= 0, true)],
  ['and', and],
  ['or', or],
  ['!', not],
  ['!!', notNot],
  ['in', inOp],
  ['if', ifOp],
  ['+', sumProduct(true)],
  ['-', minus],
  ['*', sumProduct(false)],
  ['/', divMod(true)],
  ['%', divMod(false)],
  ['min', minMax(true)],
  ['max', minMax(false)],
  ['round', round],
  ['cat', cat],
  ['substr', substr],
  ['length', length],
]);
export type { Call };
