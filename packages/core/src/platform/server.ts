import "server-only";
import { cookies } from "next/headers";
import { getServerAccessToken } from "../auth/server";
import { createPlatformClient, type PlatformClient, type PlatformClientKind } from "./client";
import { breakGlassClearAttrs, initialBreakGlassFromCookies } from "./bg-cookie";
import { initialLsnFromCookies } from "./lsn-cookie";
import { platformUrl } from "./url";

export { PlatformHttpError, type PlatformClient, type PlatformClientKind } from "./client";
export { platformUrl };

/**
 * The platform client for Server Components, Route Handlers and Server Functions, acting as the signed-in user:
 * the bearer token comes from `GET ${PLATFORM_URL}/v1/auth/token` with the incoming session cookie (fetched at most
 * once per request, React `cache()`). The platform verifies the token itself (JWKS), so it is not re-verified here.
 *
 * (Rev 7 H3, Task 13h) Read-your-writes: also reads the request's `wb_lsn_<wsid>` cookies (Next `cookies()`) and
 * seeds the returned client's per-workspace LSN store with them, so it sends `x-wb-min-lsn` on every `GET` to that
 * workspace — same as the browser client, whose cookie this is. The server never trusts the forwarded value as-is:
 * `ReplicaRouter` (Task 12a) clamps it to the primary's LSN (Rev 7b F13).
 */
export async function platformServer(opts: { client?: PlatformClientKind } = {}): Promise<PlatformClient> {
  // outside a request scope cookies() throws: no forwarded LSN then, the client still works
  const cookieStore = await cookies().catch(() => null);
  return createPlatformClient({
    baseUrl: platformUrl(),
    client: opts.client,
    initialLsn: initialLsnFromCookies(cookieStore?.getAll() ?? []),
    // (Track X) `wb_bg_<ws>` -> `x-wb-break-glass` for that workspace; a `403 break_glass_expired` drops the cookie where
    // Next allows a write (route handlers, Server Functions). A Server Component cannot, and the cookie lapses with the grant.
    initialBreakGlass: initialBreakGlassFromCookies(cookieStore?.getAll() ?? []),
    onBreakGlassExpired: (key) => {
      try {
        cookieStore?.delete(breakGlassClearAttrs(key));
      } catch {
        // read-only cookie store (a Server Component render)
      }
    },
    getAccessToken: getServerAccessToken,
  });
}
