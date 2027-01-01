import { createHmac, timingSafeEqual } from 'node:crypto';
import { compare as bcryptCompare } from 'bcryptjs';
import { PlatformError } from '../../../common/errors';

/**
 * A request carries at most this many records. Each goes through `RowWriter` (tens of ms per row) in ONE transaction that
 * holds the sync's row lock, so the cap bounds how long one call can hold a pooled connection (security review of Task 13).
 */
export const WEBHOOK_MAX_RECORDS = 250;
/** `Idempotency-Key` length cap. */
const IDEMPOTENCY_KEY_MAX = 255;

const SIG_RE = /^sha256=([0-9a-fA-F]{64})$/;

/** The HMAC key used when a sync has no secret (or none was read): the comparison still runs, and never matches. */
const NO_SECRET = 'inflow-webhook-no-secret';

/** hex HMAC-SHA256 of the raw body, as the sender computes it. */
export function signBody(rawBody: Buffer, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * `x-wb-signature: sha256=<hex>` against the HMAC of the raw bytes, compared in constant time. A malformed header, a
 * missing secret and a wrong MAC all run the same HMAC and the same comparison and return false.
 */
export function verifySignature(rawBody: Buffer, header: string, secret: string | null): boolean {
  const m = SIG_RE.exec(header.trim());
  const expected = Buffer.from(signBody(rawBody, secret ?? NO_SECRET), 'hex');
  const given = m ? Buffer.from(m[1]!, 'hex') : Buffer.alloc(expected.length);
  const equal = timingSafeEqual(expected, given);
  return equal && m !== null && secret !== null;
}

/** `x-wb-secret` against the stored bcrypt hash. A sync without a hash never matches (no bcrypt work is done for it). */
/** The bcrypt entry point, an object so tests can observe whether any bcrypt work happened. */
export const bcryptOps = { compare: bcryptCompare };

export async function verifySecretHeader(header: string, hash: string | null): Promise<boolean> {
  if (hash === null) return false;
  return bcryptOps.compare(header, hash).catch(() => false);
}

/** The first value of a header that may repeat; undefined when absent. */
export const headerOf = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * The receipt key: the sha256 of the raw body (`h:` prefix), or, when `header` is given, the sender's `Idempotency-Key`
 * (printable ASCII, at most 255 characters; `k:` prefix), so a header value can never collide with a body hash.
 * The caller passes `header` only for `x-wb-secret` calls: the HMAC covers the body and nothing else, so a captured
 * signed request could otherwise be replayed with a fresh `Idempotency-Key` and applied again.
 */
export function receiptKey(header: string | undefined, bodyHash: string): string {
  if (header === undefined) return `h:${bodyHash}`;
  // eslint-disable-next-line no-control-regex
  if (header.length === 0 || header.length > IDEMPOTENCY_KEY_MAX || !/^[\x20-\x7e]+$/.test(header)) {
    throw new PlatformError('bad_request', `Idempotency-Key must be 1 to ${IDEMPOTENCY_KEY_MAX} printable ASCII characters`);
  }
  return `k:${header}`;
}

/** The body as records: a JSON object, or an array of objects. Anything else is `422 type_mismatch` (boundary `inflow.webhook`). */
export function parseRecords(rawBody: Buffer): Record<string, unknown>[] {
  const mismatch = (message: string, issues: unknown[] = []): PlatformError =>
    new PlatformError('type_mismatch', message, { boundary: 'inflow.webhook', issues });
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw mismatch('The body is not valid JSON.');
  }
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (isObj(json)) return [json];
  if (Array.isArray(json)) {
    const bad = json.findIndex((r) => !isObj(r));
    if (bad >= 0) throw mismatch('Every element of the array must be a JSON object.', [{ path: [bad], message: 'must be an object' }]);
    if (json.length > WEBHOOK_MAX_RECORDS) {
      throw new PlatformError('payload_too_large', `A request carries at most ${WEBHOOK_MAX_RECORDS} records.`, { maxRecords: WEBHOOK_MAX_RECORDS });
    }
    return json as Record<string, unknown>[];
  }
  throw mismatch('The body must be a JSON object or an array of objects.');
}
