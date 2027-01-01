export type HeaderEntry = { key: string; value: string };

/**
 * The one switch from Report-Only to enforced for the full Content-Security-Policy (builder, ops, server API).
 * Default report-only: flip it with CSP_ENFORCE=true (read at build time by the Next apps, at start by the server)
 * after a clean week of reports. See docs/operations/security-headers.md.
 */
export const CSP_ENFORCE_DEFAULT = false;
export const CSP_ENFORCE_ENV = "CSP_ENFORCE";

export function cspEnforced(env: Record<string, string | undefined>): boolean {
  const v = env[CSP_ENFORCE_ENV]?.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return CSP_ENFORCE_DEFAULT;
}

/** The origin of a URL, or null when absent or malformed (never widen the policy on bad input). */
function originOf(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export type SecurityHeaderOptions = {
  /** NEXT_PUBLIC_PLATFORM_URL: the API origin the browser may call (and open the realtime socket to). */
  platformUrl?: string;
  dev?: boolean;
  /** Send the full CSP enforced instead of Report-Only. */
  enforce?: boolean;
  /** The app has photo/GPS fields: allow camera and geolocation for its own origin. Everything else stays off. */
  capture?: boolean;
};

/**
 * Response security headers for a Next app. Pure: `next.config.ts` calls it with the build-time env.
 *
 * - `frame-ancestors 'none'` is its own enforced Content-Security-Policy (the directive is ignored in Report-Only) next to X-Frame-Options.
 * - The full policy goes out as Content-Security-Policy-Report-Only until `enforce` is set.
 * - No Strict-Transport-Security: the front proxy owns it, and local http dev must never get it.
 * - `script-src 'unsafe-inline'` is an accepted risk, as in the admin console: Next's App Router emits inline bootstrap scripts
 *   (a per-request nonce in proxy.ts is the follow-up). `unsafe-eval` is dev-only (React Refresh).
 */
export function securityHeaders(o: SecurityHeaderOptions = {}): HeaderEntry[] {
  const api = originOf(o.platformUrl);
  const connect = ["'self'"];
  if (api) connect.push(api.origin, `${api.protocol === "https:" ? "wss:" : "ws:"}//${api.host}`);
  if (o.dev) connect.push("ws:");
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${o.dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src ${connect.join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  const self = (on: boolean | undefined) => (on ? "(self)" : "()");
  const permissions = [
    `camera=${self(o.capture)}`,
    `geolocation=${self(o.capture)}`,
    "microphone=()",
    "payment=()",
    "usb=()",
    "bluetooth=()",
    "serial=()",
    "hid=()",
    "midi=()",
    "display-capture=()",
    "accelerometer=()",
    "gyroscope=()",
    "magnetometer=()",
  ].join(", ");
  return [
    o.enforce ? { key: "Content-Security-Policy", value: policy } : { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
    ...(o.enforce ? [] : [{ key: "Content-Security-Policy-Report-Only", value: policy }]),
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: permissions },
  ];
}
