import "server-only";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { sessionCookieHeader } from "../auth/cookies";
import { platformSignOut } from "../auth/session-fetch";
import { callbackLocation, sessionCookieExpiries, signOutLocation } from "../auth/redirects";
import { platformUrl } from "../platform/url";
import { appOrigins, requestOrigin } from "../urls";
import { breakGlassClearAttrs, breakGlassKeysToClear } from "../platform/bg-cookie";

/** The `Origin` for the platform call: the request origin when it is one of the configured app origins, else the builder's. */
function configuredAppOrigin(requestOriginValue: string): string {
  return appOrigins().includes(requestOriginValue) ? requestOriginValue : appOrigins()[0]!;
}

/**
 * GET /auth/callback: where magic links and email-verification links end. Better Auth has already verified the
 * link (on the platform, `/v1/auth/magic-link/verify`) and set the session cookie; this is only a redirect hop to
 * `next`, a path or an absolute URL on either app's origin (`safeRedirectUrl`: anything else falls back to "/").
 * Better Auth reports a failed link as `?error=<CODE>`: that goes to /login with a message.
 */
export async function handleAuthCallback(request: Request) {
  return NextResponse.redirect(callbackLocation(request.url, requestOrigin(request)));
}

/** Sets the expiring session cookies (both names) on a response. */
export function clearSessionCookies(response: NextResponse) {
  for (const c of sessionCookieExpiries(process.env.NEXT_PUBLIC_COOKIE_DOMAIN)) response.cookies.set(c.name, c.value, c.options);
  return response;
}

/**
 * POST /auth/signout: ends this session on the platform (`POST /v1/auth/sign-out`, other devices stay signed in),
 * clears the cookie (both names) and returns to the login page. An optional `next` form field (a path) is passed
 * on, e.g. "Sign in with a different account" on an invite.
 */
export async function handleSignOut(request: Request) {
  const origin = requestOrigin(request);
  const cookie = sessionCookieHeader((await cookies().catch(() => null))?.getAll() ?? []);
  // The cookie is cleared below whatever the platform answers; a failed call only leaves the server session to expire.
  if (cookie) await platformSignOut({ platformUrl: platformUrl(), cookie, origin: configuredAppOrigin(origin) });
  let next: unknown = null;
  try {
    next = (await request.formData()).get("next");
  } catch {
    // no form body
  }
  return clearSessionCookies(NextResponse.redirect(signOutLocation(origin, next), { status: 303 }));
}

/**
 * GET /auth/break-glass-ended?ws=<id or slug> — where a Server Component sends the browser when the platform answers
 * `403 break_glass_expired` (a Server Component cannot delete cookies). Deletes the `wb_bg_` cookies of that grant (id and
 * slug twin) and returns to the picker with `?ended=1`, so the picker does not auto-enter a workspace again.
 */
export async function handleBreakGlassEnded(request: Request) {
  const ws = new URL(request.url).searchParams.get("ws") ?? "";
  const res = NextResponse.redirect(`${configuredAppOrigin(requestOrigin(request))}/?ended=1`, { status: 303 });
  for (const key of breakGlassKeysToClear(request.headers.get("cookie"), ws)) res.cookies.delete(breakGlassClearAttrs(key));
  return res;
}
