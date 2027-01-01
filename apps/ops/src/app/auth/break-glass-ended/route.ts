import { handleBreakGlassEnded } from "@wb/core/server/auth-routes";

export async function GET(request: Request) {
  return handleBreakGlassEnded(request);
}
