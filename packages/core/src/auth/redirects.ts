import { SESSION_COOKIE_NAMES, SECURE_SESSION_COOKIE } from "./cookies.ts";
import { safeRedirectUrl } from "../urls.ts";

export const LINK_ERROR = "That sign-in link is invalid or has expired. Request a new one.";

/**
 * Where /auth/callback sends the browser: `next` through `safeRedirectUrl` (a path, or an absolute URL on either app's
 * origin; anything else falls back to "/"), or /login with a message when Better Auth reported `?error=<CODE>`.
 */
export function callbackLocation(requestUrl: string, origin: string): string {
  const url = new URL(requestUrl);
  const nextParam = url.searchParams.get("next");
  if (url.searchParams.get("error")) {
    const login = new URL(`${origin}/login`);
    login.searchParams.set("error", LINK_ERROR);
    if (nextParam) login.searchParams.set("next", nextParam);
    return login.toString();
  }
  return safeRedirectUrl(nextParam, origin);
}

/** /login after sign-out; `next` (a form field) is kept only when it is a same-origin path. */
export function signOutLocation(origin: string, next: unknown): string {
  const login = new URL(`${origin}/login`);
  if (typeof next === "string" && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\")) login.searchParams.set("next", next);
  return login.toString();
}

/** Expiring `Set-Cookie` settings for both session cookie names (the `__Secure-` one must itself be Secure). */
export function sessionCookieExpiries(domain?: string) {
  return SESSION_COOKIE_NAMES.map((name) => ({
    name,
    value: "",
    options: { maxAge: 0, path: "/", domain: domain || undefined, secure: name === SECURE_SESSION_COOKIE, httpOnly: true, sameSite: "lax" as const },
  }));
}
