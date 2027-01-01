import type { NextRequest } from "next/server";
import { authProxy } from "@wb/core/proxy";
import { PUBLIC_PATHS } from "@/lib/public-paths";

// Next 16 proxy (formerly middleware): gate private pages on the session cookie (no network call).
export function proxy(request: NextRequest) {
  return authProxy(request, { publicPaths: PUBLIC_PATHS });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
