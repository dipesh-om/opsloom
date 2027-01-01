/**
 * The one canonical JSON: object keys sorted by code unit at every level (integer-like keys too: an object rebuilt
 * with `Object.fromEntries` would put `"10"` before `"2"` again), arrays kept in order, `undefined` properties dropped
 * and `undefined` array items `null` as `JSON.stringify` does, `toJSON` honoured, a missing value is `null`. Scalars
 * use `JSON.stringify`, so `1` and `"1"` differ. Stored hashes (`_row_hash`) depend on this output: do not change it.
 */
export function canonicalJson(value: unknown): string {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    if (obj[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  }
  return `{${parts.join(',')}}`;
}
