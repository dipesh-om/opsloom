import path from "node:path";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants.js";
import { cspEnforced, securityHeaders } from "../../packages/core/src/security-headers.ts";
import { requirePublicUrls } from "../../packages/core/src/urls.ts";

// Next sets "next-server" once the server starts and reads this file after that: a distinct title names the app in VM memory alerts.
process.title = "wb-next-ops";

// The platform API (apps/server). `/api/auth/*` is proxied to its `/v1/auth/*` so the session cookie is first-party.
// NOTE: Next 16.3.6 proxies an external rewrite as-is: it does NOT add or append the client address to x-forwarded-for
// (a client-sent header passes through verbatim). A front proxy MUST append the real client address to x-forwarded-for,
// the app MUST be reachable only through it, and IDENTITY_TRUSTED_PROXIES on the API must list the app's address
// (docs/architecture/deep-dives/identity.md, "Client address and the rate limiter").
const platformUrl = (process.env.NEXT_PUBLIC_PLATFORM_URL || "http://127.0.0.1:3003").replace(/\/+$/, "");

// Security headers on every route (docs/operations/security-headers.md). The full CSP is Report-Only until CSP_ENFORCE=true at build time.
// Camera and geolocation are allowed for this origin only: the photo and GPS fields live here. The token pages below override Referrer-Policy (later rules win).
const pageHeaders = () => securityHeaders({ platformUrl, dev: process.env.NODE_ENV !== "production", enforce: cspEnforced(process.env), capture: true });

const withReleaseCheck = (config: NextConfig) => (phase: string): NextConfig => {
  if (phase === PHASE_PRODUCTION_BUILD) requirePublicUrls("ops", process.env, process.argv);
  return config;
};

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript source (no build step).
  transpilePackages: ["@wb/ui", "@wb/core", "@wb/forms"],
  // The monorepo root (one lockfile for every app and package).
  turbopack: { root: path.join(import.meta.dirname, "../..") },
  // Next.js blocks cross-origin dev requests by default; allow both local hostnames.
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  // The floating dev indicator sits on top of the sidebar footer (Collapse).
  devIndicators: false,
  // PQ-HDR-1: no `X-Powered-By: Next.js` response header.
  poweredByHeader: false,
  // The reset token is in the URL of /auth/update-password and the invite token in /invite/<token>: never leak them through Referer.
  async headers() {
    return [
      { source: "/:path*", headers: pageHeaders() },
      ...["/auth/update-password", "/invite/:path*"].map((source) => ({ source, headers: [{ key: "Referrer-Policy", value: "no-referrer" }] })),
    ];
  },
  async rewrites() {
    return [{ source: "/api/auth/:path*", destination: `${platformUrl}/v1/auth/:path*` }];
  },
};

export default withReleaseCheck(nextConfig);
