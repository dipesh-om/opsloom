import path from "node:path";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants.js";
import { requirePublicUrls } from "../../packages/core/src/urls.ts";
import { securityHeaders } from "./src/lib/security-headers.ts";

// Next sets "next-server" once the server starts and reads this file after that: a distinct title names the app in VM memory alerts.
process.title = "wb-next-admin";

// `/api/auth/*` is proxied to the platform API's `/v1/auth/*` so the session cookie is first-party (same as ops).
// A front proxy MUST append the real client address to x-forwarded-for (see apps/ops/next.config.ts).
const platformUrl = (process.env.NEXT_PUBLIC_PLATFORM_URL || "http://127.0.0.1:3003").replace(/\/+$/, "");

const withReleaseCheck = (config: NextConfig) => (phase: string): NextConfig => {
  if (phase === PHASE_PRODUCTION_BUILD) requirePublicUrls("admin", process.env, process.argv);
  return config;
};

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript source (no build step).
  transpilePackages: ["@wb/ui", "@wb/core"],
  // The monorepo root (one lockfile for every app and package).
  turbopack: { root: path.join(import.meta.dirname, "../..") },
  // Next.js blocks cross-origin dev requests by default; allow both local hostnames.
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  // The floating dev indicator sits on top of the sidebar footer (Collapse).
  devIndicators: false,
  // PQ-HDR-1: no `X-Powered-By: Next.js` response header.
  poweredByHeader: false,
  // Task 16: strict response headers on every route; the CSP origins come from the build-time env.
  async headers() {
    const env = { NEXT_PUBLIC_PLATFORM_URL: process.env.NEXT_PUBLIC_PLATFORM_URL };
    const dev = process.env.NODE_ENV !== "production";
    // The build must pass without env: a missing platform origin falls back to the local API default (3003) with a
    // warning. Set NEXT_PUBLIC_PLATFORM_URL at build time in production, or the CSP connect-src will block the real API.
    // /api/auth is same-origin (rewrite below), so connect-src needs only 'self' plus the platform origin.
    if (!env.NEXT_PUBLIC_PLATFORM_URL) {
      if (!dev) console.warn("apps/admin: NEXT_PUBLIC_PLATFORM_URL is not set; CSP connect-src falls back to http://127.0.0.1:3003");
      env.NEXT_PUBLIC_PLATFORM_URL = "http://127.0.0.1:3003";
    }
    const headers = securityHeaders(env, { dev });
    return [{ source: "/:path*", headers }];
  },
  async rewrites() {
    return [{ source: "/api/auth/:path*", destination: `${platformUrl}/v1/auth/:path*` }];
  },
};

export default withReleaseCheck(nextConfig);
