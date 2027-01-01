import type { NextRequest } from "next/server";
import { authProxy } from "@wb/core/proxy";

// Next 16 proxy (formerly middleware): gate private pages on the session cookie (no network call).
// /api/* is never redirected: route handlers answer 401 JSON themselves.
export function proxy(request: NextRequest) {
  return authProxy(request, { publicPaths: ["/login", "/auth", "/api"] });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
