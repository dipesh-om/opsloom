import type { NextRequest } from "next/server";
import { authProxy } from "@wb/core/proxy";

// Next 16 proxy (formerly middleware): gate private pages on the session cookie (no network call).
// /invite/<token> is public so an invitee can see the invite before signing in. /api/* is never
// redirected: route handlers answer for themselves (/api/integrations/execute → 401 JSON without a
// session; /api/mock/* is public so the executor can call it server to server).
export function proxy(request: NextRequest) {
  return authProxy(request, { publicPaths: ["/login", "/auth", "/invite", "/api"] });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
