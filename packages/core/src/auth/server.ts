import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { platformUrl } from "../platform/url";
import { fetchServerToken, fetchServerUser, type ServerAuthUser } from "./session-fetch";

/** The request's cookies, or [] outside a request scope. */
async function requestCookies() {
  const store = await cookies().catch(() => null);
  return store?.getAll() ?? [];
}

/**
 * The cookies first, then the URL: reading the request's cookies opts the page into per-request rendering, so a build
 * with no NEXT_PUBLIC_PLATFORM_URL set never reaches the URL check (it is read at request time, never at build).
 */
async function withRequest() {
  const cookies = await requestCookies();
  return { cookies, platformUrl: platformUrl() };
}

/** The platform bearer token for the incoming request (server-side `GET /v1/auth/token`), once per request. */
export const getServerAccessToken = cache(async (): Promise<string | null> =>
  fetchServerToken(await withRequest()),
);

/** The signed-in user (verified by the platform with the session cookie), or null; once per request. */
export const getUser = cache(async (): Promise<ServerAuthUser | null> =>
  fetchServerUser(await withRequest()),
);

export type { ServerAuthUser };
