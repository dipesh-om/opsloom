// E2E API helpers (02-interfaces.md §11.5): set up test data through the platform as a seed user, with unique keys,
// so suites never depend on each other or on the demo seed. Never logs the publishable key or any token.
import { currentTier, emailFor, tenantFor, type Tenant } from './tenant.ts';
import { createPlatformClient, type PlatformClient } from '@wb/core/platform/client';
import { SEED_PASSWORD, clearSignInRateLimit, type SeedUser } from './auth.ts';
import { envUrl, urlFrom } from './urls.ts';

export type { SeedUser };

type Env = Record<string, string | undefined>;

export type ApiOptions = {
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Read at call time; defaults to `process.env`. */
  env?: Env;
  /** Clock for the token cache (ms); defaults to `Date.now`. */
  now?: () => number;
  /** Waits `ms` between 429 retries; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
};

/** The `x-wb-client` kind a platform client sends: the builder app, or the ops app (row writes then record origin `ui`). */
export type ClientKind = 'builder' | 'ops';

export type Api = {
  /** A real access token for `user` (Better Auth sign-in), cached until a minute before it expires. */
  tokenFor(user: SeedUser): Promise<string>;
  /** A platform client acting as `user` (`x-wb-client` defaults to `builder`); signs in eagerly so bad setup fails fast. */
  platformAs(user: SeedUser, opts?: { client?: ClientKind; retryLimited?: boolean }): Promise<PlatformClient>;
};

const REFRESH_MARGIN_MS = 60_000;

/** A 429 from the workspace or user bucket is answered with Retry-After: a fixture waits for it up to this many times, at most `LIMITED_MAX_WAIT_MS` each. */
const LIMITED_ATTEMPTS = 6;
const LIMITED_MAX_WAIT_MS = 30_000;

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Throws unless `url` is local (127.0.0.1, localhost, ::1), or `SEED_ALLOW_REMOTE=1` (the same opt-out as
 * `scripts/seed/lib/api.mjs`): the seed password must never be sent to a remote Auth.
 */
export function assertLocalAuthUrl(url: string, env: Env, name = 'Auth URL'): void {
  if (env.SEED_ALLOW_REMOTE === '1') return;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (!LOCAL_HOSTS.has(host)) throw new Error(`${name} host ${host} is not local; refusing to send seed-user credentials (set SEED_ALLOW_REMOTE=1 to override)`);
}

/** The helpers over an injectable fetch, env and clock (the module exports bind them to the real ones). */
export function createApi(opts: ApiOptions = {}): Api {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const env = () => opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  /**
   * `doFetch` that waits out a 429 (the guard denies before the handler runs, so a retry never repeats a write). A serial
   * @full run seeds hundreds of rows as one user and drains the 300 per minute user bucket; the default limits stay as they are.
   */
  const fetchWaitingOutLimits: typeof fetch = async (input, init) => {
    for (let attempt = 1; ; attempt++) {
      const res = await doFetch(input, init);
      if (res.status !== 429 || attempt >= LIMITED_ATTEMPTS) return res;
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5_000, LIMITED_MAX_WAIT_MS));
    }
  };
  const cache = new Map<SeedUser, { token: string; expiresAt: number }>();
  const pending = new Map<SeedUser, Promise<string>>();

  async function signIn(user: SeedUser): Promise<string> {
    const e = env();
    const baseUrl = urlFrom(e, 'PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL').replace(/\/+$/, '');
    assertLocalAuthUrl(baseUrl, e, 'Platform URL (PLATFORM_URL)'); // the seed password goes there
    const origin = urlFrom(e, 'BUILDER_URL');
    // Better Auth (spec 9.10): sign in, keep the session cookie, then fetch the 15-minute access token
    const signInReq = () =>
      doFetch(`${baseUrl}/v1/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ email: emailFor(user), password: SEED_PASSWORD }),
      });
    // the same counter reset as before a sign-in through the login page (E2E_CLEAR_RATE_LIMITS=1, a loopback test database only): a production build
    // runs fast enough that the API sign-ins of setup alone pass 10 a minute
    await clearSignInRateLimit();
    let res = await signInReq();
    // the sign-in limiter is 10/min per address: wait out the window once on 429
    if (res.status === 429) {
      const ra = Number(res.headers.get('x-retry-after') ?? res.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 61_000, 65_000)));
      res = await signInReq();
    }
    if (!res.ok) throw new Error(`sign-in failed for ${user}: ${res.status}`);
    const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    const tr = await doFetch(`${baseUrl}/v1/auth/token`, { headers: { cookie } });
    const body = (await tr.json().catch(() => ({}))) as { token?: unknown };
    if (!tr.ok || typeof body.token !== 'string') throw new Error(`sign-in failed for ${user}: token ${tr.status}`);
    const exp = (JSON.parse(Buffer.from(body.token.split('.')[1] ?? '', 'base64url').toString() || '{}') as { exp?: number }).exp;
    // relative to the injected clock: the token says when it expires on the real one
    cache.set(user, { token: body.token, expiresAt: now() + (exp ? exp * 1000 - Date.now() : 900_000) });
    return body.token;
  }

  async function tokenFor(user: SeedUser): Promise<string> {
    const hit = cache.get(user);
    if (hit && hit.expiresAt - REFRESH_MARGIN_MS > now()) return hit.token;
    // One sign-in at a time per user, even when several requests need a fresh token together.
    let p = pending.get(user);
    if (!p) {
      p = signIn(user).finally(() => pending.delete(user));
      pending.set(user, p);
    }
    return p;
  }

  /**
   * One fresh sign-in after a 401: a cached token can outlive its session (a spec that ends a user's sessions, or a session gone during a
   * run of several hours), and the server then answers 401 "Session ended" well before the token itself expires. The token that was refused
   * leaves the cache, the request goes out once more with a new one, and a second 401 is the answer.
   */
  const resigningOn401 = (user: SeedUser, inner: typeof fetch): typeof fetch => async (input, init) => {
    const res = await inner(input, init);
    if (res.status !== 401) return res;
    const headers = new Headers(init?.headers);
    const sent = headers.get('authorization');
    if (!sent) return res;
    if (cache.get(user) && `Bearer ${cache.get(user)!.token}` === sent) cache.delete(user);
    headers.set('authorization', `Bearer ${await tokenFor(user)}`);
    return inner(input, { ...init, headers });
  };

  async function platformAs(user: SeedUser, o: { client?: ClientKind; retryLimited?: boolean } = {}): Promise<PlatformClient> {
    const e = env();
    const baseUrl = urlFrom(e, 'PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL').replace(/\/+$/, '');
    assertLocalAuthUrl(baseUrl, e, 'Platform URL (PLATFORM_URL)'); // the bearer token goes there
    await tokenFor(user);
    return createPlatformClient({
      baseUrl,
      client: o.client ?? 'builder',
      getAccessToken: () => tokenFor(user),
      fetch: resigningOn401(user, o.retryLimited ? fetchWaitingOutLimits : doFetch),
    });
  }

  return { tokenFor, platformAs };
}

const api = createApi();

/** A platform client acting as the seed user `user` (password sign-in with `password123`, token cached per user). */
export function platformAs(user: SeedUser): Promise<PlatformClient> {
  // a loaded run drains the platform's per-user bucket during setup: wait out the 429 (the guard denies before the handler, so a retry never repeats a write)
  return api.platformAs(user, { retryLimited: true });
}

/** `platformAs` without the 429 wait: for a spec that needs to SEE a 429 (the limits console). Same sign-in and token cache. */
export function platformAsSeeingLimits(user: SeedUser): Promise<PlatformClient> {
  return api.platformAs(user);
}

let seq = 0;

/**
 * A key unique across calls (and, with the time and random parts, across runs) that always matches the column key
 * pattern `^[a-z][a-z0-9_]{0,62}$`: the prefix is lower-cased, other characters become `_`, a leading non-letter
 * gets `k_`, and the prefix is cut so the `_<suffix>` always fits. Pass `maxLength` 41 for role, connector,
 * operation and attribute keys (`^[a-z][a-z0-9_]{1,40}$`).
 */
export function uniqueKey(prefix: string, maxLength = 63): string {
  let p = prefix
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!p) p = 'k';
  else if (!/^[a-z]/.test(p)) p = `k_${p}`;
  seq = (seq + 1) % 36 ** 3;
  const rand = Math.floor(Math.random() * 36 ** 3).toString(36).padStart(3, '0');
  const suffix = `${Date.now().toString(36)}${seq.toString(36).padStart(3, '0')}${rand}`;
  const room = Math.max(1, maxLength - suffix.length - 1);
  return `${p.slice(0, room).replace(/_+$/, '') || 'k'}_${suffix}`.slice(0, maxLength);
}

// --- ops e2e (Track G) ---

/** The workspace the run signs in to: the demo world on a T2 run, the `core` workspace when E2E_TIER=t1. */
export const WORKSPACE: Tenant = tenantFor(currentTier());

export function platformUrl(): string {
  const url = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL').replace(/\/+$/, '');
  assertLocalAuthUrl(url, process.env, 'Platform URL (PLATFORM_URL)');
  return url;
}

/** A platform client acting as `user` with the ops client kind (row writes record origin `ui`); same sign-in as `platformAs`. Fixture calls wait out a 429. */
export function apiAs(user: SeedUser): Promise<PlatformClient> {
  return api.platformAs(user, { client: 'ops', retryLimited: true });
}
