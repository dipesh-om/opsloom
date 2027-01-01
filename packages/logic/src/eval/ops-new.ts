// The operators new in v2 (spec §4.1): param, list, value, text and date operators. (`rule` is Task 10.)
import { Dec } from '../decimal.ts';
import * as dates from './dates.ts';
import { placesOf } from './ops-forms.ts';
import { POISON, textCost, numOf, toNum, truthy, type Call, type OpImpl } from './values.ts';

const isEmpty = (v: unknown) => v === null || v === undefined || v === '';
const has = Object.prototype.hasOwnProperty;

/** A wrong operand type: an error in strict mode, empty in legacy mode. */
function wrongType(k: Call, what: string): null | typeof POISON {
  return k.c.mode === 'strict' ? k.c.fail('type_mismatch', `${k.op} needs ${what}.`, k.path) : null;
}

const param: OpImpl = (k) => {
  const name = k.arg(0);
  if (name === POISON) return POISON;
  const params = k.c.params;
  if (typeof name !== 'string' || params === undefined || !has.call(params, name)) {
    return k.c.fail('invalid_argument', `Unknown param "${typeof name === 'string' ? name : ''}".`, k.path);
  }
  return params[name];
};

const find: OpImpl = (k) => {
  const list = k.arg(0);
  if (list === POISON) return POISON;
  if (!Array.isArray(list)) return null;
  for (const element of list) {
    k.tick();
    const v = k.arg(1, element, true);
    if (v === POISON) return POISON;
    if (truthy(v)) return element;
  }
  return null;
};

const sum: OpImpl = (k) => {
  const list = k.arg(0);
  if (list === POISON) return POISON;
  if (!Array.isArray(list)) return wrongType(k, 'a list');
  let acc = Dec.ZERO;
  for (const element of list) {
    k.tick();
    const v = k.args.length > 1 ? k.arg(1, element, true) : element;
    if (v === POISON) return POISON;
    const n = k.c.num(v, k.sub(k.args.length > 1 ? 1 : 0));
    if (n === null) return k.c.bad();
    acc = acc.add(n);
  }
  return acc;
};

const count: OpImpl = (k) => {
  const list = k.arg(0);
  if (list === POISON) return POISON;
  if (!Array.isArray(list)) return k.c.mode === 'strict' ? wrongType(k, 'a list') : 0;
  if (k.args.length < 2) return list.length;
  let n = 0;
  for (const element of list) {
    k.tick();
    const v = k.arg(1, element, true);
    if (v === POISON) return POISON;
    if (truthy(v)) n++;
  }
  return n;
};

const coalesce: OpImpl = (k) => {
  for (let i = 0; i < k.args.length; i++) {
    const v = k.arg(i);
    if (v === POISON) return POISON;
    if (!isEmpty(v)) return v;
  }
  return null;
};

const abs: OpImpl = (k) => {
  const v = k.arg(0);
  if (v === POISON) return POISON;
  const x = k.c.num(v, k.path);
  return x === null ? k.c.bad() : x.abs();
};

const rounding = (kind: 'floor' | 'ceil'): OpImpl => (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  const x = k.c.num(v[0], k.path);
  if (x === null) return k.c.bad();
  const places = placesOf(k, v, 1);
  if (places === POISON) return POISON;
  return kind === 'floor' ? x.floor(places) : x.ceil(places);
};

// Text only. toLocale*Case('und') is the root locale, so Node and Chromium agree and a Turkish default never applies.
const textOp = (fn: (s: string) => string): OpImpl => (k) => {
  const v = k.arg(0);
  if (v === POISON) return POISON;
  if (typeof v !== 'string') return wrongType(k, 'a text');
  k.tick(textCost(v));
  return fn(v);
};

/** A date operator over text and whole-number operands; a bad date, zone or range is invalid_argument. */
const dateOp = (kinds: ('text' | 'int')[], fn: (...a: never[]) => unknown): OpImpl => (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  const args: unknown[] = [];
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] === 'text') {
      if (typeof v[i] !== 'string') return wrongType(k, 'a date or text');
      args.push(v[i]);
    } else {
      const n = k.c.num(v[i], k.sub(i));
      if (n === null) return k.c.bad();
      const num = numOf(n);
      args.push(Number.isInteger(num) ? num : Number.NaN);
    }
  }
  try {
    return (fn as (...a: unknown[]) => unknown)(...args);
  } catch (e) {
    if (e instanceof dates.DateArgError) return k.c.fail('invalid_argument', `${k.op}: ${e.message}.`, k.path);
    throw e;
  }
};

export const NEW_OPS: ReadonlyMap<string, OpImpl> = new Map<string, OpImpl>([
  ['param', param],
  ['find', find],
  ['sum', sum],
  ['count', count],
  ['coalesce', coalesce],
  ['abs', abs],
  ['floor', rounding('floor')],
  ['ceil', rounding('ceil')],
  ['lower', textOp((s) => s.toLocaleLowerCase('und'))],
  ['upper', textOp((s) => s.toLocaleUpperCase('und'))],
  ['trim', textOp((s) => s.trim())],
  ['days_between', dateOp(['text', 'text'], dates.daysBetween)],
  ['add_days', dateOp(['text', 'int'], dates.addDays)],
  ['add_minutes', dateOp(['text', 'int'], dates.addMinutes)],
  ['local_date', dateOp(['text', 'text'], dates.localDate)],
  ['day_of_week', dateOp(['text'], dates.dayOfWeek)],
  ['week_start', dateOp(['text'], dates.weekStart)],
  ['month_start', dateOp(['text'], dates.monthStart)],
]);
