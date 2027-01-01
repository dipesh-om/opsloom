// Links between the two apps (spec §1 "Auth across the two apps") and safe post-login redirects.
// NEXT_PUBLIC_* are inlined at build time, so read them with literal property access.

const DEFAULT_BUILDER = "http://127.0.0.1:3001";
const DEFAULT_OPS = "http://127.0.0.1:3002";
const DEFAULT_ADMIN = "http://127.0.0.1:3005";

function trimSlash(url: string) {
  return url.replace(/\/+$/, "");
}

export function builderOrigin(): string {
  return trimSlash(process.env.NEXT_PUBLIC_BUILDER_URL || DEFAULT_BUILDER);
}

export function opsOrigin(): string {
  return trimSlash(process.env.NEXT_PUBLIC_OPS_URL || DEFAULT_OPS);
}

/** Empty in production when `NEXT_PUBLIC_ADMIN_URL` is unset: the local console port is never a production origin. */
export function adminOrigin(): string {
  return trimSlash(process.env.NEXT_PUBLIC_ADMIN_URL || (process.env.NODE_ENV === "production" ? "" : DEFAULT_ADMIN));
}

function join(origin: string, path: string) {
  if (!path) return origin;
  return `${origin}${path.startsWith("/") ? "" : "/"}${path}`;
}

/** Absolute URL into the builder app, e.g. `builderUrl(`/w/${ws}`)`. */
export function builderUrl(path = "/"): string {
  return join(builderOrigin(), path);
}

/** Absolute URL into the ops app, e.g. `opsUrl(`/invite/${token}`)`. */
export function opsUrl(path = "/"): string {
  return join(opsOrigin(), path);
}

/** Absolute URL into the platform admin console, e.g. `adminUrl("/workspaces")`. */
export function adminUrl(path = "/"): string {
  return join(adminOrigin(), path);
}

/** Every app origin (for allow-listing redirects). */
export function appOrigins(): string[] {
  return [builderOrigin(), opsOrigin(), adminOrigin()].filter(Boolean);
}

/** Control characters (tab, CR, LF: browsers strip them, so `/\t/evil.example` becomes `//evil.example`) and backslashes. */
// eslint-disable-next-line no-control-regex
const UNSAFE_NEXT = /[\u0000-\u001f\u007f\\]/;

/**
 * The target of a login `next` when signed in already: a same-origin path, or an absolute URL on one of `allowedOrigins`
 * (default both apps); null for anything else (host-relative, control characters, backslashes, other origins).
 */
export function signedInTarget(next: string | null | undefined, allowedOrigins: string[] = appOrigins()): string | null {
  if (!next || UNSAFE_NEXT.test(next)) return null;
  if (next.startsWith("/")) return next.startsWith("//") ? null : next;
  try {
    const url = new URL(next);
    if ((url.protocol === "http:" || url.protocol === "https:") && allowedOrigins.map(trimSlash).includes(url.origin)) return url.toString();
  } catch {
    // not a URL
  }
  return null;
}

/**
 * Resolves a `next` redirect target. Relative paths ("/w/x") stay on `currentOrigin`; absolute URLs are only
 * accepted when their origin is `currentOrigin` or one of `allowedOrigins` (by default both app origins).
 * Anything else (other hosts, `//evil.com`, `javascript:`) falls back to `${currentOrigin}${fallback}`.
 */
export function safeRedirectUrl(
  next: string | null | undefined,
  currentOrigin: string,
  allowedOrigins: string[] = appOrigins(),
  fallback = "/",
): string {
  const base = trimSlash(currentOrigin);
  const fallbackUrl = `${base}${fallback}`;
  if (!next) return fallbackUrl;
  const value = next.trim();
  if (UNSAFE_NEXT.test(value)) return fallbackUrl;
  if (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) {
    return `${base}${value}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return fallbackUrl;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fallbackUrl;
  const allowed = new Set([base, ...allowedOrigins.map(trimSlash)]);
  if (!allowed.has(parsed.origin)) return fallbackUrl;
  return parsed.toString();
}

/** The origin the browser actually used (request.url may say "localhost" while the user is on 127.0.0.1). */
export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? url.host;
  const proto = request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  return `${proto}://${host}`;
}

/** This machine as a URL host (`new URL(...).hostname`): localhost, `*.localhost`, 127.0.0.0/8, `::1` and its mapped form, 0.0.0.0. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "0.0.0.0" || host === "[::1]" || host.startsWith("[::ffff:7f");
}

/** The variables in `names` that a release build must not ship: unset, not a URL, or pointing at this machine. */
export function unsetPublicUrls(env: Record<string, string | undefined>, names: readonly string[]): string[] {
  return names.filter((name) => {
    try {
      return isLoopbackHost(new URL(env[name] ?? "").hostname);
    } catch {
      return true;
    }
  });
}

/**
 * Called from each app's next.config.ts in the production-build phase. NEXT_PUBLIC_* are inlined at build time, so a release build
 * (`WB_RELEASE_BUILD=1`, set by whoever builds for a server: the window 1 runbook (internal)) refuses missing or local origins. Check
 * builds (verify, local `npm run build`) are untouched, and so is `next typegen`, which runs in the same phase (hence the argv check).
 */
export function requirePublicUrls(app: string, env: Record<string, string | undefined>, argv: readonly string[]): void {
  if (env.WB_RELEASE_BUILD !== "1" || !argv.includes("build")) return;
  const unset = unsetPublicUrls(env, ["NEXT_PUBLIC_PLATFORM_URL", "NEXT_PUBLIC_BUILDER_URL", "NEXT_PUBLIC_OPS_URL", "NEXT_PUBLIC_ADMIN_URL"]);
  if (unset.length > 0) throw new Error(`apps/${app}: set ${unset.join(", ")} to the public URLs before a release build (unset or localhost would ship to every browser)`);
}

/** The dev-only pointer to the local mail catcher appended to the "check your inbox" messages; empty in production. */
export function localMailHint(nodeEnv: string | undefined = process.env.NODE_ENV): string {
  return nodeEnv === "production" ? "" : " Locally: Mailpit at http://127.0.0.1:55324";
}
