import { handleAuthCallback } from "@wb/core/server/auth-routes";

// Magic-link / invite / recovery callback. `next` may point at the builder app (allow-listed by origin).
export async function GET(request: Request) {
  return handleAuthCallback(request);
}
