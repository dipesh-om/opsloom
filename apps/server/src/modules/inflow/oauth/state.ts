import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { PlatformError } from '../../../common/errors';

/**
 * The `state` of an OAuth authorization request (Track H Task 1): `base64url(JSON payload) + '.' + base64url(HMAC-SHA256)`
 * with `OAUTH_STATE_SECRET` (never the internal-token key). It carries who started the flow and for which connection, so the public callback needs
 * no session; the `n` nonce is also stored on the connection and is single-use (the service clears it on first use).
 */
export interface StatePayload {
  /** connection id */
  c: string;
  /** workspace id */
  w: string;
  /** user id who pressed Connect */
  u: string;
  /** provider key (`google`) */
  p: string;
  /** single-use nonce */
  n: string;
  /** `bindingHash` of the random value in the httpOnly cookie set at `start`: only the browser that started the flow may finish it */
  b: string;
  /** expiry, seconds since the epoch */
  exp: number;
}

export const STATE_TTL_SECONDS = 600;

/** Hash of the browser-binding cookie value, as carried in the signed state. */
export const bindingHash = (cookieValue: string): string => createHash('sha256').update(cookieValue).digest('base64url');

const invalid = (): PlatformError => new PlatformError('invalid_state', 'invalid_state');
// a distinct MAC domain (as `launch.` below): the HMAC of a bare body, from any other user of the key, is never a state
const mac = (body: string, secret: string): Buffer => createHmac('sha256', secret).update(`state.${body}`).digest();

export function signState(p: StatePayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  return `${body}.${mac(body, secret).toString('base64url')}`;
}

/** The payload of a state we signed, unexpired (and, when `provider` is given, for that provider); else throws `invalid_state`. Never throws anything else. */
export function verifyState(s: string, secret: string, now: Date = new Date(), provider?: string): StatePayload {
  if (typeof s !== 'string' || s.length > 4096) throw invalid();
  const parts = s.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw invalid();
  const [body, sig] = parts as [string, string];
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  const o = p as Partial<StatePayload> | null;
  if (
    o === null || typeof o !== 'object' ||
    typeof o.c !== 'string' || typeof o.w !== 'string' || typeof o.u !== 'string' || typeof o.p !== 'string' || typeof o.n !== 'string' || typeof o.b !== 'string' ||
    typeof o.exp !== 'number' || !Number.isFinite(o.exp)
  ) {
    throw invalid();
  }
  if (o.exp * 1000 < now.getTime()) throw invalid();
  if (provider !== undefined && o.p !== provider) throw invalid();
  return o as StatePayload;
}

/** Lifetime of the launch URL `start` hands the builder: just long enough for the browser to follow it. */
export const LAUNCH_TTL_SECONDS = 120;

/** What a launch URL carries: the provider, the random browser-binding value to set as a cookie, and where to send the browser. */
export interface LaunchPayload {
  /** provider key */
  p: string;
  /** the browser-binding cookie value (its `bindingHash` is in the signed state inside `to`) */
  b: string;
  /** the provider authorize URL */
  to: string;
  /** expiry, seconds since the epoch */
  exp: number;
}

// a distinct MAC domain: a state can never be replayed as a launch token or the reverse
const launchMac = (body: string, secret: string): Buffer => createHmac('sha256', secret).update(`launch.${body}`).digest();

export function signLaunch(p: LaunchPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  return `${body}.${launchMac(body, secret).toString('base64url')}`;
}

/** The payload of a launch token we signed, unexpired and for `provider`; else throws `invalid_state`. */
export function verifyLaunch(s: unknown, secret: string, provider: string, now: Date = new Date()): LaunchPayload {
  if (typeof s !== 'string' || s.length > 8192) throw invalid();
  const parts = s.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw invalid();
  const [body, sig] = parts as [string, string];
  const given = Buffer.from(sig, 'base64url');
  const expected = launchMac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();
  let o: Partial<LaunchPayload> | null;
  try {
    o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<LaunchPayload> | null;
  } catch {
    throw invalid();
  }
  if (o === null || typeof o !== 'object' || typeof o.p !== 'string' || typeof o.b !== 'string' || typeof o.to !== 'string' || typeof o.exp !== 'number' || !Number.isFinite(o.exp)) throw invalid();
  if (o.exp * 1000 < now.getTime() || o.p !== provider) throw invalid();
  return o as LaunchPayload;
}
