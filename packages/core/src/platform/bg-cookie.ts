// @wb/core/platform/bg-cookie: the `wb_bg_<ws>` break-glass cookie (02-interfaces.md §12.10; Track X). The admin console's
// "Open read-only in ops" action sets it (value = grant id, `max-age` = seconds until the grant expires, path `/`,
// SameSite=Lax, domain NEXT_PUBLIC_COOKIE_DOMAIN); the platform client reads it and sends `x-wb-break-glass` for that
// workspace only, and clears it on `403 break_glass_expired`. The grant id is not a secret (the server accepts it only
// from the grant's holder), so the cookie is readable by script. Pure and DOM-free, like `./lsn-cookie.ts`.
import { WB_BG_COOKIE } from "@wb/types";

const PREFIX = "wb_bg_";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9_-]+$/;

/** Every `wb_bg_<ws>=<grant uuid>` pair of a `Cookie` header (or `document.cookie`), keyed by the workspace id or slug. Anything else is ignored. */
export function readBreakGlassCookies(cookieHeader: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name.startsWith(PREFIX)) continue;
    const ws = name.slice(PREFIX.length);
    if (!ws) continue;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      continue;
    }
    if (UUID_RE.test(value)) out[ws] = value;
  }
  return out;
}

/** `platformServer()`'s bridge from Next's `cookies().getAll()` to `createPlatformClient`'s `initialBreakGlass` seed. */
export function initialBreakGlassFromCookies(entries: readonly { name: string; value: string }[]): Record<string, string> {
  return readBreakGlassCookies(entries.map((c) => `${c.name}=${c.value}`).join("; "));
}

/** The cookie `Domain` the break-glass cookies are set and cleared with: NEXT_PUBLIC_COOKIE_DOMAIN when set, else none (host-only). One rule for browser and server clears. */
function breakGlassCookieDomain(): string | undefined {
  return process.env.NEXT_PUBLIC_COOKIE_DOMAIN || undefined;
}

/** The attributes (name, path, domain) that delete `wb_bg_<ws>` however it is deleted (document.cookie, Next `cookies()`, a response). */
export function breakGlassClearAttrs(ws: string): { name: string; path: string; domain?: string } {
  if (!KEY_RE.test(ws)) throw new Error("invalid wb_bg cookie name");
  const domain = breakGlassCookieDomain();
  return { name: WB_BG_COOKIE(ws), path: "/", ...(domain ? { domain } : {}) };
}

/** The `document.cookie` assignment that deletes `wb_bg_<ws>` (same domain, path and SameSite it was set with). */
export function serializeBreakGlassClear(ws: string): string {
  const { name, path, domain } = breakGlassClearAttrs(ws);
  return `${name}=; Max-Age=0; Path=${path}; SameSite=Lax${domain ? `; Domain=${domain}` : ""}`;
}

/** Every `wb_bg_` cookie key to delete when the grant behind `ws` (id or slug) has ended: `ws` and its id/slug twin (same grant id). */
export function breakGlassKeysToClear(cookieHeader: string | null | undefined, ws: string): string[] {
  const all = readBreakGlassCookies(cookieHeader);
  const grant = all[ws];
  const keys = new Set<string>(KEY_RE.test(ws) ? [ws] : []);
  if (grant) for (const [k, v] of Object.entries(all)) if (v === grant && KEY_RE.test(k)) keys.add(k);
  return [...keys];
}

/** Whether a `BREAK_GLASS_ENDED_EVENT` detail is about the banner's own grant (same grant id, else the same workspace id as key). */
export function breakGlassEndedMatches(
  detail: { key?: string; grantId?: string } | null | undefined,
  own: { grantId?: string; workspaceId?: string },
): boolean {
  if (detail?.grantId) return detail.grantId === own.grantId;
  return !!detail?.key && detail.key === own.workspaceId;
}
