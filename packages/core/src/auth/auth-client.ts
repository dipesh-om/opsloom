import { createAuthClient } from "better-auth/react";
import { authBaseURL } from "./auth-base-url";
import { jwtClient, magicLinkClient, twoFactorClient } from "better-auth/client/plugins";

/**
 * The browser's Better Auth client. `/api/auth` is the Next rewrite to the platform's `/v1/auth` (both apps'
 * next.config.ts), so the session cookie (`wb.session_token`) is first-party.
 */
export const authClient = createAuthClient({
  baseURL: authBaseURL(),
  plugins: [jwtClient(), magicLinkClient(), twoFactorClient()],
});

export type AuthClient = typeof authClient;
