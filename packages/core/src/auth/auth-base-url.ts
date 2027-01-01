/**
 * Base URL of the browser's Better Auth client: the page origin plus `/api/auth` (the Next rewrite to the platform), so the
 * session cookie stays first-party. Better Auth rejects a relative base URL, and "use client" modules are also evaluated
 * on the server during SSR where there is no `window`: use a placeholder origin there (the client is only called in the browser).
 */
export function authBaseURL(win: { location: { origin: string } } | undefined = typeof window === "undefined" ? undefined : window): string {
  return `${win?.location.origin ?? "http://localhost"}/api/auth`;
}
