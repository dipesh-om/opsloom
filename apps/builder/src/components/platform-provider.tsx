"use client";

import * as React from "react";
import { getAccessToken } from "@wb/core/auth/access-token";
import { createPlatformClient } from "@wb/core/platform/client";
import { PlatformProvider } from "@wb/core/platform/react";
import { configureRealtime } from "@wb/core/realtime/socket";

// NEXT_PUBLIC_* values are inlined at build time, so they must be read with literal property access.
function platformUrl(): string {
  const url = process.env.NEXT_PUBLIC_PLATFORM_URL;
  if (url) return url;
  // Prerender (build) has no request to make: a build must not need the env. In the browser a missing value is a
  // misconfiguration and must fail loudly.
  if (typeof window === "undefined") return "";
  throw new Error("NEXT_PUBLIC_PLATFORM_URL must be set (see apps/builder/.env.example).");
}

/** One platform client for the builder (`x-wb-client: builder`, bearer token from `GET /api/auth/token`), mounted once in the root layout. */
export function BuilderPlatformProvider({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(() => {
    const baseUrl = platformUrl();
    // The socket.io realtime client connects to the same origin with the same token; no socket opens here.
    if (typeof window !== "undefined" && baseUrl) configureRealtime({ url: baseUrl, getAccessToken });
    return createPlatformClient({ baseUrl, client: "builder", getAccessToken });
  });
  return <PlatformProvider client={client}>{children}</PlatformProvider>;
}
