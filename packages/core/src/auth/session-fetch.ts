import { sessionCookieHeader } from "./cookies.ts";

type Cookie = { name: string; value: string };

export type ServerAuthUser = { id: string; email: string | null; name: string | null; image: string | null };

function authUrl(platformUrl: string, path: string) {
  return `${platformUrl.replace(/\/+$/, "")}/v1/auth${path}`;
}

/** Server-side `GET /v1/auth/token` with the incoming session cookie. Null with no cookie, 401 or any failure. */
export async function fetchServerToken(opts: { platformUrl: string; cookies: readonly Cookie[]; fetch?: typeof fetch }): Promise<string | null> {
  const cookie = sessionCookieHeader(opts.cookies);
  if (!cookie) return null;
  try {
    const res = await (opts.fetch ?? fetch)(authUrl(opts.platformUrl, "/token"), { headers: { cookie, accept: "application/json" }, cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
    return typeof body?.token === "string" && body.token ? body.token : null;
  } catch {
    return null;
  }
}

/** Server-side `GET /v1/auth/get-session` with the incoming session cookie: the user, or null when signed out. */
export async function fetchServerUser(opts: { platformUrl: string; cookies: readonly Cookie[]; fetch?: typeof fetch }): Promise<ServerAuthUser | null> {
  const cookie = sessionCookieHeader(opts.cookies);
  if (!cookie) return null;
  try {
    const res = await (opts.fetch ?? fetch)(authUrl(opts.platformUrl, "/get-session"), { headers: { cookie, accept: "application/json" }, cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { user?: { id?: unknown; email?: unknown; name?: unknown; image?: unknown } } | null;
    const u = body?.user;
    if (!u || typeof u.id !== "string") return null;
    return {
      id: u.id,
      email: typeof u.email === "string" ? u.email : null,
      name: typeof u.name === "string" ? u.name : null,
      image: typeof u.image === "string" ? u.image : null,
    };
  } catch {
    return null;
  }
}

/**
 * `POST /v1/auth/sign-out` with the session cookie and an app `Origin` (Better Auth checks it on a cookie-bearing POST).
 * Never throws; a non-2xx answer or a network failure is logged (status or error name only: no cookie, no body) and
 * resolves false.
 */
export async function platformSignOut(opts: {
  platformUrl: string;
  cookie: string;
  origin: string;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}): Promise<boolean> {
  const log = opts.log ?? ((m: string) => console.error(m));
  try {
    const res = await (opts.fetch ?? fetch)(authUrl(opts.platformUrl, "/sign-out"), {
      method: "POST",
      headers: { cookie: opts.cookie, origin: opts.origin, "content-type": "application/json" },
      body: "{}",
      cache: "no-store",
    });
    if (!res.ok) {
      log(`auth sign-out: platform answered ${res.status}; the local cookie is cleared, the server session expires on its own`);
      return false;
    }
    return true;
  } catch (e) {
    log(`auth sign-out: platform unreachable (${e instanceof Error ? e.name : "error"}); the local cookie is cleared`);
    return false;
  }
}
