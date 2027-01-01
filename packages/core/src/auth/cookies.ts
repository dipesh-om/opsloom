/**
 * The Better Auth session cookie (cookiePrefix `wb`). Over https Better Auth prefixes Secure cookies, so a deployed
 * session is `__Secure-wb.session_token`: every reader accepts both names.
 */
const SESSION_COOKIE = "wb.session_token";
export const SECURE_SESSION_COOKIE = `__Secure-${SESSION_COOKIE}`;
export const SESSION_COOKIE_NAMES = [SESSION_COOKIE, SECURE_SESSION_COOKIE] as const;

type NamedCookie = { name: string; value: string };

/** True when the request carries a non-empty session cookie (presence only: nothing is verified here). */
export function hasSessionCookie(cookies: readonly NamedCookie[]): boolean {
  return cookies.some((c) => (SESSION_COOKIE_NAMES as readonly string[]).includes(c.name) && c.value !== "");
}

/** A `cookie` request header carrying only the session cookie(s), for server-to-platform calls. */
export function sessionCookieHeader(cookies: readonly NamedCookie[]): string {
  return cookies
    .filter((c) => (SESSION_COOKIE_NAMES as readonly string[]).includes(c.name) && c.value !== "")
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}
