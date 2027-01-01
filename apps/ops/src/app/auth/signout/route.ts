import { handleSignOut } from "@wb/core/server/auth-routes";

export async function POST(request: Request) {
  return handleSignOut(request);
}
