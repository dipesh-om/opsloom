import { createHmac, timingSafeEqual } from 'node:crypto';
import { STORAGE_BUCKETS, type StorageBucket } from './storage-common';

// Capability tokens of the local-disk backend. `v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`; the MAC covers
// a purpose-separating domain string plus the payload segment, and the payload names its own `kind` ('up' | 'down'),
// so an upload token can never pass as a download token (or the reverse), nor as a token of another feature that
// shares the secret. Bucket and path live ONLY here: the HTTP routes never take a key from the client.

/** Safe as a file name: the jti becomes `<root>/.tokens/<jti>`. */
const JTI_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DOMAIN = 'wb-storage-local-token-v1\n';

export type LocalTokenKind = 'up' | 'down';

export interface UploadClaims {
  v: 1;
  kind: 'up';
  bucket: StorageBucket;
  path: string;
  maxBytes: number;
  mime: string;
  /** Unique id; the upload route claims it (create-only file) so a token uploads at most once. */
  jti: string;
  exp: number;
}
export interface DownloadClaims {
  v: 1;
  kind: 'down';
  bucket: StorageBucket;
  path: string;
  /** Download file name (Content-Disposition attachment); absent: no disposition. */
  name?: string;
  exp: number;
}
export type LocalClaims = UploadClaims | DownloadClaims;

const b64 = (b: Buffer): string => b.toString('base64url');

function mac(secret: string, payloadB64: string): Buffer {
  return createHmac('sha256', secret).update(DOMAIN).update(payloadB64).digest();
}

export function signLocalToken(secret: string, claims: LocalClaims): string {
  const payload = b64(Buffer.from(JSON.stringify(claims), 'utf8'));
  return `v1.${payload}.${b64(mac(secret, payload))}`;
}

/** The verified claims, or `null` for anything wrong (format, MAC, purpose, expiry, shape). Never throws, never says why. */
export function verifyLocalToken(secret: string, token: unknown, kind: LocalTokenKind, now = Date.now()): LocalClaims | null {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, payload, sig] = parts as [string, string, string];
  const given = Buffer.from(sig, 'base64url');
  const want = mac(secret, payload);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  let c: { v?: unknown; kind?: unknown; exp?: unknown; bucket?: unknown; path?: unknown; maxBytes?: unknown; mime?: unknown; name?: unknown; jti?: unknown };
  try {
    c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof c;
  } catch {
    return null;
  }
  if (c === null || typeof c !== 'object' || c.v !== 1 || c.kind !== kind) return null;
  if (typeof c.exp !== 'number' || !(c.exp > now)) return null;
  if (!(STORAGE_BUCKETS as readonly string[]).includes(c.bucket as string) || typeof c.path !== 'string') return null;
  if (kind === 'up') {
    if (typeof c.maxBytes !== 'number' || !Number.isSafeInteger(c.maxBytes) || c.maxBytes < 0 || typeof c.mime !== 'string') return null;
    if (typeof c.jti !== 'string' || !JTI_RE.test(c.jti)) return null;
  } else if (c.name !== undefined && typeof c.name !== 'string') return null;
  return c as unknown as LocalClaims;
}
