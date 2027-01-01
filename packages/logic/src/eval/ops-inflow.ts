// Inflow's filter allowlist (json-logic-js 2.0.5 semantics) over own-property paths and exact decimals. The list
// operators bind the current element as the data root (reduce: {current, accumulator}), as json-logic-js does.
import { Dec } from '../decimal.ts';
import { ifOp } from './ops-forms.ts';
import { POISON, toNum, truthy, type Call, type OpImpl } from './values.ts';

const isEmptyValue = (v: unknown) => v === null || v === undefined || v === '';

// The keys of `missing` are one array argument or the arguments themselves; a key is missing when its value is empty.
function missingOf(k: Call, keys: unknown[]): unknown[] {
  return keys.filter((key) => isEmptyValue(k.c.resolve(k.data, key === null || key === undefined ? '' : String(key))));
}

const missing: OpImpl = (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  return missingOf(k, Array.isArray(v[0]) ? (v[0] as unknown[]) : v);
};

const missingSome: OpImpl = (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  // Inflow's missing_some compares with Number(need): an empty need (null, "" or spaces) counts as 0.
  const need = v[0] === null || v[0] === undefined || (typeof v[0] === 'string' && v[0].trim() === '') ? Dec.ZERO : toNum(v[0]);
  const keys = Array.isArray(v[1]) ? (v[1] as unknown[]) : [];
  const are = missingOf(k, keys);
  return need !== null && keys.length - are.length >= Number(need.toString()) ? [] : are;
};

/** The rule (argument 1) applied to each element of the list (argument 0). POISON stops at the first failing element. */
function each(k: Call, fn: (value: unknown, element: unknown) => boolean | void): unknown[] | typeof POISON | null {
  const list = k.arg(0);
  if (list === POISON) return POISON;
  if (!Array.isArray(list)) return null;
  for (const element of list) {
    k.tick();
    const v = k.arg(1, element, true);
    if (v === POISON) return POISON;
    if (fn(v, element) === false) break;
  }
  return list;
}

const filterOf = (k: Call): unknown[] | typeof POISON => {
  const out: unknown[] = [];
  const r = each(k, (v, el) => void (truthy(v) && out.push(el)));
  return r === POISON ? POISON : out;
};

const filter: OpImpl = (k) => filterOf(k);

const map: OpImpl = (k) => {
  const out: unknown[] = [];
  const r = each(k, (v) => void out.push(v));
  return r === POISON ? POISON : out;
};

const reduce: OpImpl = (k) => {
  const list = k.arg(0);
  if (list === POISON) return POISON;
  let acc: unknown = k.args.length > 2 ? k.arg(2) : null;
  if (acc === POISON) return POISON;
  if (!Array.isArray(list)) return acc;
  for (const current of list) {
    k.tick();
    acc = k.arg(1, { current, accumulator: acc }, true);
    if (acc === POISON) return POISON;
  }
  return acc;
};

const all: OpImpl = (k) => {
  let result = true;
  const r = each(k, (v) => {
    if (!truthy(v)) return (result = false);
  });
  if (r === POISON) return POISON;
  return Array.isArray(r) && r.length > 0 && result;
};

const none: OpImpl = (k) => {
  const f = filterOf(k);
  return f === POISON ? POISON : f.length === 0;
};
const some: OpImpl = (k) => {
  const f = filterOf(k);
  return f === POISON ? POISON : f.length > 0;
};

const merge: OpImpl = (k) => {
  const v = k.all();
  if (v === POISON) return POISON;
  const out: unknown[] = [];
  for (const part of v) {
    // Copying is work: an accumulator merged once per element of a long list would otherwise cost n^2 unseen.
    k.tick(Array.isArray(part) ? part.length : 1);
    if (Array.isArray(part)) for (const item of part) out.push(item);
    else out.push(part);
  }
  return out;
};

export const INFLOW_OPS: ReadonlyMap<string, OpImpl> = new Map<string, OpImpl>([
  ['missing', missing],
  ['missing_some', missingSome],
  ['?:', ifOp],
  ['filter', filter],
  ['map', map],
  ['reduce', reduce],
  ['all', all],
  ['none', none],
  ['some', some],
  ['merge', merge],
]);
