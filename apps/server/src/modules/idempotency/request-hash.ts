import { createHash } from 'node:crypto';

/** `request_idempotency.key` (0001 check): 8–128 characters of `[A-Za-z0-9_.:-]`; a uuidv7 fits. */
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

export const isValidIdempotencyKey = (key: string): boolean => IDEMPOTENCY_KEY_RE.test(key);

/**
 * JSON with every object's keys sorted (recursively), so `{a, b}` and `{b, a}` serialize alike. Otherwise exactly
 * `JSON.stringify` (`toJSON` honoured, `undefined` properties dropped, `undefined` array items → `null`); a missing
 * body (`undefined`) is `null`.
 */
export function canonicalJson(value: unknown): string {
  const out = JSON.stringify(value, (_key, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const src = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(src).sort().map((k) => [k, src[k]]));
  });
  return out ?? 'null';
}

/**
 * (Rev 7b F4) `sha256(method + ' ' + concretePath + '\n' + canonicalJson(body))`, hex. `concretePath` is the request
 * path as received, ids filled in, without the query string (`/v1/runs/0192…/transitions/approve`), never the route
 * pattern: the same key on another run, table or row is a mismatch.
 */
export function requestHash(method: string, concretePath: string, body: unknown): string {
  return createHash('sha256').update(`${method.toUpperCase()} ${concretePath}\n${canonicalJson(body)}`).digest('hex');
}
