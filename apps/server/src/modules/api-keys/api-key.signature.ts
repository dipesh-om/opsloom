import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SealedSecret } from '../../common/secrets/secret-box';

// FF4 3/3: optional HMAC request signing per API key. The recipe is documented for callers in docs/reference/features/security.md.
//
//   x-wb-timestamp: <unix seconds, integer>
//   x-wb-signature: sha256=<lower-case hex of HMAC-SHA256(key = the signing secret as shown, message = signingString)>
//   signingString = "v1\n" + timestamp + "\n" + METHOD + "\n" + path-and-query + "\n" + raw body bytes
//
// Newline is the separator because it cannot occur in a request target (it is percent-encoded), so no (path, body) pair can
// be re-split into another one; METHOD and the target are in the message so a signature cannot move to another endpoint.

/** A timestamp may be this far from the server clock, in either direction. */
export const SIGNATURE_WINDOW_SECONDS = 300;
export const SIGNATURE_HEADER = 'x-wb-signature';
export const TIMESTAMP_HEADER = 'x-wb-timestamp';

const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const TIMESTAMP_RE = /^[0-9]{1,12}$/;

/** `wbs_` + 32 random bytes in base64url. The HMAC key is this string as shown (UTF-8 bytes), so a shell can use it as is. */
export const generateSigningSecret = (): string => `wbs_${randomBytes(32).toString('base64url')}`;

export function signingString(timestamp: string, method: string, target: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`v1\n${timestamp}\n${method}\n${target}\n`, 'utf8'), body]);
}

const hmac = (secret: Buffer | string, message: Buffer): Buffer => createHmac('sha256', secret).update(message).digest();

/** The `x-wb-signature` header value a caller sends (also what the specs and `docs/reference/features/security.md` use). */
export const signRequest = (secret: string, timestamp: string, method: string, target: string, body: Buffer): string =>
  `sha256=${hmac(secret, signingString(timestamp, method, target, body)).toString('hex')}`;

/** The 32 signature bytes of a well-formed header, or null (any other shape, including several joined headers, is malformed). */
export function parseSignature(header: string | undefined): Buffer | null {
  const m = typeof header === 'string' ? SIGNATURE_RE.exec(header) : null;
  return m ? Buffer.from(m[1] as string, 'hex') : null;
}

/** Integer seconds, or null for anything that is not 1 to 12 plain decimal digits. */
export function parseTimestamp(header: string | undefined): number | null {
  return typeof header === 'string' && TIMESTAMP_RE.test(header) ? Number(header) : null;
}

/** Constant-time check of a presented signature against the expected one (both 32 bytes; a length mismatch is false without comparing). */
export function signatureMatches(secret: Buffer, provided: Buffer, timestamp: string, method: string, target: string, body: Buffer): boolean {
  const expected = hmac(secret, signingString(timestamp, method, target, body));
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

// ---- storage -----------------------------------------------------------------------------------------------------------

/** The name part of the secret's AAD (`secretAad(ws, name, id)`): the key row id is the `id`, so a ciphertext cannot be moved to another key or workspace. */
export const SIGNING_SECRET_NAME = 'apikey:signing';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** `public.api_keys.signing_secret_sealed`: dek version (uint32 BE) | nonce (12) | ciphertext + GCM tag. */
export function packSealed(s: SealedSecret): Buffer {
  const v = Buffer.alloc(4);
  v.writeUInt32BE(s.dekVersion);
  return Buffer.concat([v, s.nonce, s.ciphertext]);
}

export function unpackSealed(b: Buffer): SealedSecret {
  if (b.length < 4 + NONCE_BYTES + TAG_BYTES + 1) throw new Error('signing secret: malformed ciphertext');
  return { dekVersion: b.readUInt32BE(0), nonce: b.subarray(4, 4 + NONCE_BYTES), ciphertext: b.subarray(4 + NONCE_BYTES) };
}
