// @wb/core/platform/lsn-cookie: the `wb_lsn_<wsid>` cookie (02-interfaces.md §5 events.ts `WB_LSN_COOKIE`; Rev 7 H3,
// Task 13h) that carries read-your-writes across a page load. `createPlatformClient` (./client.ts) writes it in the
// browser whenever a workspace's stored LSN rises and seeds its in-memory store from it on start; `platformServer()`
// (./server.ts) reads it through Next's `cookies()` and forwards the value as `x-wb-min-lsn` on GETs (the server
// never trusts it — Task 12a's `ReplicaRouter` clamp, Rev 7b F13, is the real defence). Kept free of `next/headers`
// and DOM globals so it is plain, dependency-free and testable under `node --test`.
import { WB_LSN_COOKIE } from "@wb/types";

/** `wb_lsn_<ws>` — the frozen cookie-name helper (02-interfaces.md §5, decided Rev 7 H3), re-exported under the name
 * this task's interface list uses. */
export const lsnCookieName = WB_LSN_COOKIE;

/** A Postgres WAL position `X/Y`, case-insensitive (02 §4/§7). Format only — the server clamps the value, never here. */
const LSN_RE = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/i;

/**
 * Parses every `wb_lsn_<ws>=<lsn>` pair out of a `Cookie` request header (or `document.cookie`), keyed by workspace
 * id. Cookies that don't start with `wb_lsn_`, an empty workspace id, or a value that is not a well-formed LSN are
 * ignored (never thrown).
 */
export function readLsnCookies(cookieHeader: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name.startsWith("wb_lsn_")) continue;
    const ws = name.slice("wb_lsn_".length);
    if (!ws) continue;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      continue; // malformed percent-encoding: treated as absent
    }
    if (LSN_RE.test(value)) out[ws] = value;
  }
  return out;
}

/**
 * The `document.cookie` assignment (or a `Set-Cookie` value) for `wb_lsn_<ws>` (Rev 7 H3): `Max-Age=300` (5 min),
 * `Path=/`, `SameSite=Lax`; not `HttpOnly` — the client itself writes it.
 */
export function serializeLsnCookie(ws: string, lsn: string): string {
  // The workspace id and LSN come from URLs/response headers, so they must not be able to add cookie attributes.
  if (!/^[A-Za-z0-9_-]+$/.test(ws) || !LSN_RE.test(lsn)) throw new Error("invalid wb_lsn cookie name or value");
  // The LSN alphabet ([0-9A-F/]) is a plain cookie-octet (RFC 6265): no percent-encoding, so the value round-trips
  // byte for byte through `document.cookie` and is easy to eyeball in devtools.
  return `${lsnCookieName(ws)}=${lsn}; Max-Age=300; Path=/; SameSite=Lax`;
}

/**
 * `platformServer()`'s bridge from Next's `cookies().getAll()` (name/value pairs) to `createPlatformClient`'s
 * `initialLsn` seed. Pure (no `next/headers`) so it is unit-testable on its own: `next/headers` has no `exports` map
 * in this repo's Next version and is only resolvable inside Next's own bundler, so `./server.ts` cannot be imported
 * under plain `node --test` — this function carries the part of `platformServer()` that matters for tests.
 */
export function initialLsnFromCookies(entries: readonly { name: string; value: string }[]): Record<string, string> {
  return readLsnCookies(entries.map((c) => `${c.name}=${c.value}`).join("; "));
}
