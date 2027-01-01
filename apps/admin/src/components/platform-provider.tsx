"use client";

import * as React from "react";
import { getAccessToken } from "@wb/core/auth/access-token";
import { createPlatformClient } from "@wb/core/platform/client";
import { PlatformProvider } from "@wb/core/platform/react";

// NEXT_PUBLIC_* values are inlined at build time, so they must be read with literal property access.
function platformUrl(): string {
  const url = process.env.NEXT_PUBLIC_PLATFORM_URL;
  if (url) return url;
  // Prerender (build) has no request to make; in the browser a missing value is a misconfiguration.
  if (typeof window === "undefined") return "";
  throw new Error("NEXT_PUBLIC_PLATFORM_URL must be set (see .env.example).");
}

/** One platform client for the console, authenticated with the Better Auth session (`getAccessToken()` fetches and caches the token). */
export function AdminPlatformProvider({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(() =>
    createPlatformClient({
      baseUrl: platformUrl(),
      client: "admin",
      getAccessToken,
    }),
  );
  return <PlatformProvider client={client}>{children}</PlatformProvider>;
}
