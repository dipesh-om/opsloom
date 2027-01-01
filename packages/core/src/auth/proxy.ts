import { NextResponse, type NextRequest } from "next/server";
import { loginRedirect, type AuthProxyOptions } from "./proxy-logic";

export type { AuthProxyOptions };

/**
 * Next 16 `proxy.ts` helper: redirects anonymous users to the login page (`?next=<original path>`), by the presence
 * of the session cookie only (`wb.session_token` or `__Secure-wb.session_token`). No network call.
 *
 * ```ts
 * export function proxy(request: NextRequest) {
 *   return authProxy(request, { publicPaths: ["/login", "/auth"] });
 * }
 * ```
 */
export function authProxy(request: NextRequest, options: AuthProxyOptions = {}) {
  const target = loginRedirect(
    { pathname: request.nextUrl.pathname, search: request.nextUrl.search, cookies: request.cookies.getAll() },
    options,
  );
  if (!target) return NextResponse.next({ request });
  const redirect = request.nextUrl.clone();
  const [pathname, query] = target.split("?");
  redirect.pathname = pathname!;
  redirect.search = query ? `?${query}` : "";
  return NextResponse.redirect(redirect);
}
