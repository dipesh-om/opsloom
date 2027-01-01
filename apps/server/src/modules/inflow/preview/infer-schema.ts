import type { JsonType, TypeSchema } from '@wb/types';

// Track E Task 14: a TypeSchema guessed from sample records (the record schema of a source). Pure: no I/O, no user code.

const MAX_DEPTH = 6;
const MAX_KEYS = 200;
const SELECT_MIN_SAMPLES = 50;
const SELECT_MAX_DISTINCT = 20;
const NUMERIC = /^-?(0|[1-9]\d*)(\.\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?$/;
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const OPTION_MAX_CHARS = 100;
const KEY_MAX_CHARS = 200;
const URL_RE = /^https?:\/\/[^\s]+$/i;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const validDate = (s: string): boolean => !Number.isNaN(Date.parse(s.length === 10 ? `${s}T00:00:00Z` : s.replace(' ', 'T')));

function nullable(s: TypeSchema, isNull: boolean): TypeSchema {
  if (!isNull) return s;
  return { ...s, type: [...(Array.isArray(s.type) ? s.type : [s.type]), 'null'] as JsonType[] };
}

/** The schema of one field from all its observed non-null values (`total` counts every sample, null ones included). */
function inferValues(values: unknown[], total: number, depth: number): TypeSchema {
  const text: TypeSchema = { type: 'string', 'x-wb-type': 'text' };
  if (values.length === 0) return text;
  if (values.every((v) => typeof v === 'boolean')) return { type: 'boolean', 'x-wb-type': 'boolean' };
  if (values.every((v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && NUMERIC.test(v) && Number.isFinite(Number(v))))) {
    return { type: 'number', 'x-wb-type': 'number' };
  }
  if (values.every((v) => typeof v === 'string')) {
    const strs = values as string[];
    if (strs.every((s) => DATE.test(s) && validDate(s))) return { type: 'string', 'x-wb-type': 'date', format: 'date' };
    if (strs.every((s) => DATETIME.test(s) && validDate(s))) return { type: 'string', 'x-wb-type': 'datetime', format: 'date-time' };
    if (strs.every((s) => EMAIL.test(s))) return { type: 'string', 'x-wb-type': 'email', format: 'email' };
    if (strs.every((s) => URL_RE.test(s))) return { type: 'string', 'x-wb-type': 'url', format: 'uri' };
    const distinct = new Set(strs);
    if (total >= SELECT_MIN_SAMPLES && distinct.size <= SELECT_MAX_DISTINCT && strs.every((x) => x.length <= OPTION_MAX_CHARS)) return { type: 'string', 'x-wb-type': 'select', 'x-wb-options': [...distinct].sort() };
    return text;
  }
  if (values.every(isObject)) return depth >= MAX_DEPTH ? { type: 'object', 'x-wb-type': 'object' } : inferObjects(values as Record<string, unknown>[], depth + 1);
  if (values.every(Array.isArray)) {
    const items = (values as unknown[][]).flat();
    const nonNull = items.filter((v) => v !== null && v !== undefined);
    const item = depth >= MAX_DEPTH ? text : nullable(inferValues(nonNull, items.length, depth + 1), nonNull.length < items.length);
    return { type: 'array', 'x-wb-type': 'list', items: item };
  }
  return text; // mixed shapes: keep it as text
}

function inferObjects(objs: Record<string, unknown>[], depth: number): TypeSchema {
  const seen = new Map<string, unknown[]>(); // non-null values per key
  const present = new Map<string, number>(); // samples with the key (null included)
  for (const o of objs) {
    for (const key of Object.keys(o)) {
      if (key.length > KEY_MAX_CHARS) continue; // a key that long is data, not a field name
      if (!seen.has(key) && seen.size >= MAX_KEYS) continue;
      const v = o[key];
      present.set(key, (present.get(key) ?? 0) + 1);
      const list = seen.get(key) ?? [];
      if (v !== null && v !== undefined) list.push(v);
      seen.set(key, list);
    }
  }
  const entries = [...seen.entries()].map(([key, vals]) => {
    const absent = (present.get(key) ?? 0) < objs.length;
    const isNull = absent || vals.length < (present.get(key) ?? 0);
    return [key, nullable(inferValues(vals, objs.length, depth), isNull)] as const;
  });
  const required = [...seen.keys()].filter((k) => present.get(k) === objs.length);
  const schema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: Object.fromEntries(entries) };
  if (required.length > 0) schema.required = required;
  return schema;
}

/**
 * Infers a `TypeSchema` from sample records. A mix of numbers and numeric strings is `number`; ISO dates `date` /
 * `datetime`; emails `email`; strings with at most 20 distinct values over at least 50 samples `select`; an absent or
 * null value makes the field nullable (and an absent one not `required`); nested objects become `object`, arrays `list`.
 */
export function inferSchema(samples: unknown[]): TypeSchema {
  const objs = samples.filter(isObject);
  if (objs.length > 0 && objs.length === samples.length) return inferObjects(objs, 0);
  if (samples.length === 0) return { type: 'object', 'x-wb-type': 'object', properties: {} };
  const nonNull = samples.filter((v) => v !== null && v !== undefined);
  return nullable(inferValues(nonNull, samples.length, 0), nonNull.length < samples.length);
}
