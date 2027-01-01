export type HeaderEntry = { key: string; value: string };

type Env = { NEXT_PUBLIC_PLATFORM_URL?: string };

/** The origin of a URL, or null when absent or malformed (never widen the policy on bad input). */
function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Response security headers for the console (Task 16, D8). Pure: `next.config.ts` calls it with the build-time env.
 *
 * The admin CSP has been enforced since Task 16 and stays enforced (it is not behind CSP_ENFORCE, which only gates builder, ops and the API).
 *
 * `script-src 'unsafe-inline'` is an ACCEPTED RISK: Next's App Router emits inline bootstrap/RSC-payload scripts, and
 * dropping it needs a per-request nonce set in `proxy.ts` (pages are already dynamic, so that is feasible; follow-up).
 * Mitigations today: the console is auth-gated, has no user-generated HTML, and everything else stays locked to
 * 'self' plus the platform origin. `unsafe-eval` is dev-only (React Refresh).
 */
export function securityHeaders(env: Env, opts: { dev?: boolean } = {}): HeaderEntry[] {
  const apis = [originOf(env.NEXT_PUBLIC_PLATFORM_URL)].filter((o): o is string => o !== null);
  const connect = ["'self'", ...new Set(apis)].join(" ");
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${opts.dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connect}${opts.dev ? " ws:" : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return [
    { key: "Content-Security-Policy", value: csp },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "no-referrer" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    // The console has no photo or GPS fields: every powerful feature is off.
    { key: "Permissions-Policy", value: "camera=(), geolocation=(), microphone=(), payment=(), usb=(), bluetooth=(), serial=(), hid=(), midi=(), display-capture=(), accelerometer=(), gyroscope=(), magnetometer=()" },
  ];
}
