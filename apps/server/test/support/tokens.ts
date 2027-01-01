import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

// 02-interfaces.md §10: seed users and workspaces (db/seed) and real Auth tokens for them.

export type SeedUser =
  | 'alice' | 'bob' | 'carol' | 'dave' | 'erin' | 'zed'
  | 'frank' | 'gita' | 'hari' | 'isha' | 'jaya' | 'kiran' | 'leela' | 'mohan'
  // platform staff (Track X): members of no workspace; their platform_members rows come from seed.sql
  | 'pat' | 'quinn' | 'vera';

export const SEED = {
  users: {
    alice: '11111111-1111-1111-1111-111111111111',
    bob: '22222222-2222-2222-2222-222222222222',
    carol: '33333333-3333-3333-3333-333333333333',
    dave: '44444444-4444-4444-4444-444444444444',
    erin: '55555555-5555-5555-5555-555555555555',
    zed: '99999999-9999-9999-9999-999999999999',
    frank: '66666666-6666-6666-6666-666666666666',
    gita: '77777777-7777-7777-7777-777777777777',
    hari: '88888888-8888-8888-8888-888888888888',
    isha: '12121212-1212-1212-1212-121212121212',
    jaya: '13131313-1313-1313-1313-131313131313',
    kiran: '14141414-1414-1414-1414-141414141414',
    leela: '15151515-1515-1515-1515-151515151515',
    mohan: '16161616-1616-1616-1616-161616161616',
    pat: '17171717-1717-1717-1717-171717171717',
    quinn: '18181818-1818-1818-1818-181818181818',
    vera: '19191919-1919-1919-1919-191919191919',
  } satisfies Record<SeedUser, string>,
  ws: {
    acme: 'acacacac-0000-0000-0000-000000000001',
    globex: 'bbbbbbbb-0000-0000-0000-000000000001',
  },
} as const;

export const SEED_PASSWORD = 'password123';

/**
 * A real access token for a seed user: Better Auth sign-in (`password123`, spec 9.10) against the API listening at
 * `TEST_AUTH_URL` when set, else the in-process server of `auth-server.ts`, cached for the jest process until a minute
 * before it expires (Better Auth rate-limits sign-ins). The apps under test verify with the same
 * `BETTER_AUTH_SECRET` and `AUTH_DB_URL` (test env), so they read the same JWKS.
 */
export async function tokenFor(user: SeedUser): Promise<string> {
  // a distinct client address per sign-in (loopback is a trusted proxy by default): the 10/min limiter is per client and
  // many test files sign in within a minute
  const clientIp = `10.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;
  return betterAuthTokenFor(user, { baseUrl: process.env.TEST_AUTH_URL ?? (await (await import('./auth-server')).authServerUrl()), clientIp });
}

/**
 * A well-formed ES256 token with the expected issuer, audience and a real seed `sub`, but signed with a freshly
 * generated key (never in the JWKS). Synchronous so it can be passed straight to `.auth(…)`.
 */
export function forgedEs256Token(sub: string = SEED.users.alice): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const issuer = `${platformUrl()}/v1/auth`;
  // no kid: the verifier tries the JWKS's ES256 key(s), so this exercises the signature check itself
  const header = b64({ alg: 'ES256', typ: 'JWT' });
  const payload = b64({ iss: issuer, aud: 'authenticated', role: 'authenticated', sub, iat: now, exp: now + 3600 });
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

// ---- Better Auth (A3, spec 9.10) ----------------------------------------------------------------------------------

function platformUrl(): string {
  return (process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003').replace(/\/+$/, '');
}

/**
 * Better Auth sign-in for a token (spec 9.10): `POST /v1/auth/sign-in/email`, keep the session cookie, then
 * `GET /v1/auth/token`. `baseUrl` is the server's origin (default `PLATFORM_PUBLIC_URL`); `origin` is the Origin header
 * Better Auth checks (default `BUILDER_URL`). Retries a 429/5xx a few times.
 */
export async function signInForToken(email: string, password: string, opts: { baseUrl?: string; origin?: string; clientIp?: string } = {}): Promise<string> {
  const base = (opts.baseUrl ?? platformUrl()).replace(/\/+$/, '');
  const origin = opts.origin ?? process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
  let lastError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(`${base}/v1/auth/sign-in/email`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...(opts.clientIp ? { 'x-forwarded-for': opts.clientIp } : {}) }, body: JSON.stringify({ email, password }) });
    if (r.ok) {
      const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
      const t = await fetch(`${base}/v1/auth/token`, { headers: { cookie } });
      const body = (await t.json().catch(() => ({}))) as { token?: string };
      if (t.ok && body.token) return body.token;
      lastError = `token ${t.status}`;
    } else {
      lastError = `${r.status}`;
    }
    if (!(lastError === '429' || lastError.startsWith('5') || lastError.startsWith('token 5'))) break;
    await new Promise((res) => setTimeout(res, 500 * (attempt + 1)));
  }
  throw new Error(`Better Auth sign-in failed for ${email}: ${lastError}`);
}

/** Better Auth token for a seed user (`<user>@example.com` / `password123`), cached per test file. */
type CachedToken = { token: string; expiresAt: number };
const baCache: Map<SeedUser, CachedToken> = ((globalThis as { __wbTokenCache?: Map<SeedUser, CachedToken> }).__wbTokenCache ??= new Map());
export async function betterAuthTokenFor(user: SeedUser, opts?: { baseUrl?: string; origin?: string; clientIp?: string }): Promise<string> {
  const hit = baCache.get(user);
  if (hit && hit.expiresAt - 60_000 > Date.now()) return hit.token;
  const token = await signInForToken(`${user}@example.com`, SEED_PASSWORD, opts);
  const exp = (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { exp?: number }).exp;
  baCache.set(user, { token, expiresAt: (exp ?? Math.floor(Date.now() / 1000) + 900) * 1000 });
  return token;
}

/** A local ES256 key pair plus its public JWKS entry, for unit tests that mint Better Auth-style tokens. */
export interface TestKey {
  kid: string;
  privateKey: KeyObject;
  /** The public JWK as `GET /v1/auth/jwks` serves it. */
  jwk: Record<string, unknown> & { kid: string };
}

export function testKey(kid = 'ba-test-1'): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' } };
}

/**
 * Mint a token shaped like Better Auth's JWT plugin output (ES256, `iss` AUTH_JWT_ISSUER, `aud` authenticated,
 * `sub`, `role`, `email`, 15 min, no `is_anonymous`). `claims` overrides any claim; `header` any header field.
 */
export function mintBetterAuthToken(
  key: TestKey,
  claims: Record<string, unknown> = {},
  opts: { issuer?: string; header?: Record<string, unknown> } = {},
): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'ES256', typ: 'JWT', kid: key.kid, ...opts.header });
  const payload = b64({ iss: opts.issuer ?? `${platformUrl()}/v1/auth`, aud: 'authenticated', role: 'authenticated', sub: SEED.users.alice, email: 'alice@example.com', iat: now, exp: now + 900, ...claims });
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${header}.${payload}.${signature}`;
}
