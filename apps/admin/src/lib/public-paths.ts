/** Paths the console proxy lets through without a session. `/api/auth` is the Better Auth sign-in/sign-out/token API (rewritten to the platform API), which must be reachable before there is a session. */
export const PUBLIC_PATHS = ["/login", "/auth", "/api/auth"];
