import { hasSessionCookie } from "./cookies.ts";

export type AuthProxyOptions = {
  /** Path prefixes reachable without a session (e.g. ["/login", "/auth", "/invite"]). */
  publicPaths?: string[];
  /** Where anonymous users are sent. Default "/login". */
  loginPath?: string;
};

/**
 * The redirect target for an anonymous request to a private path (`/login?next=<path+search>`), or null to let it
 * through. Optimistic: only the presence of the session cookie is checked, no network call. `JwtGuard` and the
 * pages' `getUser()` stay authoritative (a stale cookie lands on /login, which renders the form).
 */
export function loginRedirect(
  req: { pathname: string; search: string; cookies: readonly { name: string; value: string }[] },
  options: AuthProxyOptions = {},
): string | null {
  const publicPaths = options.publicPaths ?? ["/login", "/auth"];
  const loginPath = options.loginPath ?? "/login";
  const { pathname } = req;
  if (pathname === loginPath) return null;
  const isPublic = publicPaths.some((p) => pathname === p || pathname.startsWith(p.endsWith("/") ? p : `${p}/`));
  if (isPublic || hasSessionCookie(req.cookies)) return null;
  const next = pathname + req.search;
  return next === "/" ? loginPath : `${loginPath}?next=${encodeURIComponent(next)}`;
}
