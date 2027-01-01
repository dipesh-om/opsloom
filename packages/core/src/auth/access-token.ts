/**
 * `getAccessToken()`: the platform bearer token of the signed-in browser user (a short-lived ES256 JWT from
 * `GET /api/auth/token`, authenticated by the session cookie). Cached until 60 s before its `exp`; concurrent
 * callers share one request; any failure means "signed out" (null, nothing cached).
 */

export const REFRESH_SKEW_MS = 60_000;

export type AccessTokenSourceOptions = {
  /** Resolves a fresh JWT, or null when there is no session. May throw (treated as null). */
  fetchToken: () => Promise<string | null>;
  now?: () => number;
  skewMs?: number;
};

/** `exp` of a JWT in ms since the epoch, without verifying it (the platform verifies); null when unreadable. */
export function jwtExpiryMs(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const exp = (JSON.parse(atob(b64)) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export function createAccessTokenSource(opts: AccessTokenSourceOptions): { get(): Promise<string | null>; clear(): void } {
  const now = opts.now ?? Date.now;
  const skew = opts.skewMs ?? REFRESH_SKEW_MS;
  let cached: { token: string; refreshAt: number } | null = null;
  let inflight: Promise<string | null> | null = null;

  const load = async (): Promise<string | null> => {
    try {
      const token = await opts.fetchToken();
      if (!token) {
        cached = null;
        return null;
      }
      const exp = jwtExpiryMs(token);
      // no readable exp: do not cache, ask again next time
      cached = exp === null ? null : { token, refreshAt: exp - skew };
      return token;
    } catch {
      cached = null;
      return null;
    }
  };

  return {
    async get() {
      if (cached && now() < cached.refreshAt) return cached.token;
      inflight ??= load().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    clear() {
      cached = null;
    },
  };
}

/** `GET <baseUrl>/token` with the session cookie; `{ token }` on success, null on 401 or any failure. */
export async function fetchBrowserToken(baseUrl = "/api/auth", fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const res = await fetchImpl(`${baseUrl}/token`, { credentials: "same-origin", headers: { accept: "application/json" } });
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
  return typeof body?.token === "string" && body.token ? body.token : null;
}

const browserSource = createAccessTokenSource({ fetchToken: () => fetchBrowserToken() });

/**
 * The browser's current platform token, or null when signed out. Safe to call per request.
 * Browser only: the cache is module-level, which on a server would be shared between users' requests, and a relative
 * `/api/auth` URL has no meaning there. On the server this resolves null and never touches the cache; server code uses
 * `getServerAccessToken()` (auth/server.ts), cached per request.
 */
export function getAccessToken(): Promise<string | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  return browserSource.get();
}

/** Drops the cached token (call after sign-out or sign-in). */
export function clearAccessToken(): void {
  browserSource.clear();
}
