import type { PlatformMeDTO } from "@wb/types";
import { createPlatformClient } from "../platform/client.ts";

/** `GET /v1/platform/me` as the signed-in browser user; null for no platform role or any failure (no link is shown). */
export function loadPlatformMe(opts: {
  baseUrl: string | undefined;
  getAccessToken: () => Promise<string | null>;
  fetch?: typeof fetch;
}): Promise<PlatformMeDTO | null> {
  if (!opts.baseUrl) return Promise.resolve(null);
  return createPlatformClient({ baseUrl: opts.baseUrl, getAccessToken: opts.getAccessToken, fetch: opts.fetch })
    .get<PlatformMeDTO>("/v1/platform/me")
    .catch(() => null);
}

/** The cache key of `GET /v1/platform/me`: per user, so a switch of account never shows the previous user's answer. */
export const platformMeKey = (userId: string) => ["platform", "me", userId] as const;

/** Whether the Admin console link shows: a platform role and a configured console origin. */
export const adminConsoleVisible = (me: Pick<PlatformMeDTO, "role"> | null | undefined, origin: string): boolean => Boolean(me?.role && origin);
