import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Per-client API keys (FF4): `wb_<env>_<prefix>_<secret>`.
 *  - `env` is `live` (production) or `test`, so a key pasted into the wrong environment is recognisable at a glance;
 *  - `prefix` is 10 base32 characters (50 random bits), public: it is listed in the UI and used to find the row;
 *  - `secret` is 52 base32 characters (260 random bits); only its sha256 is stored. A high-entropy random secret needs
 *    no slow hash (nothing to brute-force), and sha256 keeps the per-request check cheap.
 * The key is shown once, at creation.
 */
export const API_KEY_RE = /^wb_(live|test)_([a-z2-7]{10})_([a-z2-7]{52})$/;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** `length` uniformly random base32 characters (256 is a multiple of 32, so `byte & 31` has no modulo bias). */
function randomBase32(length: number): string {
  let out = '';
  for (const b of randomBytes(length)) out += ALPHABET[b & 31];
  return out;
}

export interface GeneratedApiKey {
  /** The full key: shown to the caller once, never stored or logged. */
  key: string;
  prefix: string;
  secret: string;
  /** sha256 of the secret (32 bytes): the only thing stored. */
  hash: Buffer;
}

export const hashSecret = (secret: string): Buffer => createHash('sha256').update(secret, 'utf8').digest();

export function generateApiKey(env: 'live' | 'test'): GeneratedApiKey {
  const prefix = randomBase32(10);
  const secret = randomBase32(52);
  return { key: `wb_${env}_${prefix}_${secret}`, prefix, secret, hash: hashSecret(secret) };
}

export interface ParsedApiKey {
  env: 'live' | 'test';
  prefix: string;
  secret: string;
}

/** Splits a well-formed key; anything else (including trailing whitespace or other case) is null. */
export function parseApiKey(raw: string): ParsedApiKey | null {
  const m = API_KEY_RE.exec(raw);
  return m ? { env: m[1] as 'live' | 'test', prefix: m[2] as string, secret: m[3] as string } : null;
}

/** Constant-time digest comparison; digests of different length are simply unequal (`timingSafeEqual` would throw). */
export function hashesEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** `Authorization: Bearer wb_…` marks an API key (told apart from a JWT by the prefix, before any JWT verification). Capture 1 is the key. */
export const API_KEY_BEARER_RE = /^Bearer\s+(wb_\S*)\s*$/i;

export const isApiKeyAuthorization = (header: string | undefined): boolean => typeof header === 'string' && API_KEY_BEARER_RE.test(header);
