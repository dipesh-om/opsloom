import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookSignatureConfig } from '@wb/types';
import { verifySignature } from './webhook-auth';

// CE-I2: signature verification for inbound webhook endpoints with a configured scheme, and the current/previous secret
// pair. Pure functions: the service decides which secrets exist and what "now" is.

/** Used for a missing secret slot so the HMAC and the comparison still run (no timing signal for "no secret"). */
const NO_SECRET = 'inflow-webhook-no-secret';
const DEFAULT_TOLERANCE_SECONDS = 300;

const DIGEST_BYTES = { sha256: 32, sha512: 64 } as const;

/** The MAC bytes carried by a header value in the configured form, or null when the value is not in that form. */
function decodeMac(value: string, cfg: WebhookSignatureConfig): Buffer | null {
  let v = value.trim();
  if (cfg.prefix) {
    if (!v.startsWith(cfg.prefix)) return null;
    v = v.slice(cfg.prefix.length);
  }
  const want = DIGEST_BYTES[cfg.algorithm];
  if (cfg.encoding === 'hex') return new RegExp(`^[0-9a-fA-F]{${want * 2}}$`).test(v) ? Buffer.from(v, 'hex') : null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return null;
  const out = Buffer.from(v, 'base64');
  return out.length === want && out.toString('base64') === v ? out : null;
}

/** Seconds since the epoch from a header value in seconds or milliseconds, or null. */
function timestampMs(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,13}$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return n < 1e11 ? n * 1000 : n;
}

/**
 * Checks the configured scheme against up to two secrets (current first, then the previous one while its grace window
 * lasts). Every slot always runs the HMAC and the comparison; a missing header, a malformed value, a stale timestamp and
 * a wrong MAC all end in false.
 */
export function verifyConfigured(rawBody: Buffer, header: (name: string) => string | undefined, cfg: WebhookSignatureConfig, secrets: string[], nowMs: number): boolean {
  const given = decodeMac(header(cfg.header) ?? '', cfg);
  let fresh = true;
  let data: Buffer | string = rawBody;
  if (cfg.timestampHeader) {
    const raw = header(cfg.timestampHeader);
    const ts = timestampMs(raw);
    fresh = ts !== null && Math.abs(nowMs - ts) <= (cfg.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS) * 1000;
    data = Buffer.concat([Buffer.from(`${raw?.trim() ?? ''}.`), rawBody]);
  }
  const want = DIGEST_BYTES[cfg.algorithm];
  let ok = false;
  for (let i = 0; i < 2; i++) {
    const secret = secrets[i];
    const expected = createHmac(cfg.algorithm, secret ?? NO_SECRET).update(data).digest();
    const equal = timingSafeEqual(expected, given ?? Buffer.alloc(want));
    ok = (equal && given !== null && secret !== undefined) || ok;
  }
  return ok && fresh;
}

/** The default `x-wb-signature: sha256=<hex>` scheme against up to two secrets. */
export function verifyDefault(rawBody: Buffer, header: string, secrets: string[]): boolean {
  let ok = false;
  for (let i = 0; i < 2; i++) ok = verifySignature(rawBody, header, secrets[i] ?? null) || ok;
  return ok;
}
