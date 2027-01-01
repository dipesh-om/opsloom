// Port of v2 `private.jsonb_diff` (records_collab): `{"a.b": {from, to}}` for every leaf that differs. Nested objects
// are walked up to 3 levels deep, arrays and scalars compare as whole values, a missing value is JSON null (so a
// missing key and an explicit null are equal), and equality is jsonb equality (object key order does not count).

import { isDeepStrictEqual } from 'node:util';
import { isObject } from '../../common/is-object';

export type JsonDiff = Record<string, { from: unknown; to: unknown }>;

const MAX_DEPTH = 3;


const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;

function diff(a: unknown, b: unknown, prefix: string, depth: number, out: JsonDiff): void {
  const oa = isObject(a) ? a : {};
  const ob = isObject(b) ? b : {};
  // `order by 1` in the SQL: keys sorted (byte order; JS sorts by UTF-16 code unit, equal for BMP text).
  const keys = [...new Set([...Object.keys(oa), ...Object.keys(ob)])].sort();
  for (const k of keys) {
    const va = own(oa, k);
    const vb = own(ob, k);
    if (isDeepStrictEqual(va ?? null, vb ?? null)) continue; // jsonb equality: deep, key order ignored, undefined read as null
    if (isObject(va) && isObject(vb) && depth < MAX_DEPTH) {
      diff(va, vb, `${prefix}${k}.`, depth + 1, out);
    } else {
      Object.defineProperty(out, prefix + k, {
        value: { from: va === undefined ? null : va, to: vb === undefined ? null : vb },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
}

/** The changed leaves between two JSON objects, keyed by dot path; a non-object side reads as `{}`. */
export function jsonDiff(a: unknown, b: unknown): JsonDiff {
  const out: JsonDiff = {};
  diff(a, b, '', 0, out);
  return out;
}
