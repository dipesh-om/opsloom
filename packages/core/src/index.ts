// @wb/core — shared, isomorphic building blocks for apps/builder and apps/ops.
// Server-only modules live on their own paths so they never reach a client bundle:
//   @wb/core/server            getUser, getServerAccessToken (the platform's get-session / token, with the cookie)
//   @wb/core/proxy             authProxy (for proxy.ts)
//   @wb/core/server/workspace  requireUser, listMyWorkspaces, getMe, loadWorkspaceContext
//   @wb/core/platform/server   platformServer (the platform API client with the session's token)
//   @wb/core/server/sidebar    readSidebarOpen
//   @wb/core/server/auth-routes handleAuthCallback, handleSignOut
// The isomorphic platform API client is on @wb/core/platform/client (createPlatformClient, PlatformHttpError).
// UI pieces: @wb/core/shell/*, @wb/core/auth/login-form.

export * from "./types/tenancy";

export { parseRpcError, errorMessage, STALE_MESSAGE, type ParsedRpcError, type RpcErrorKind } from "./errors";
export * from "./permissions";
export * from "./urls";
export { getPath } from "./json";
export * from "./files";
export * from "./storage-upload";
export { qk, type QueryKeyFactory } from "./query/keys";

export { QueryProvider, getQueryClient, makeQueryClient } from "./query/provider";
