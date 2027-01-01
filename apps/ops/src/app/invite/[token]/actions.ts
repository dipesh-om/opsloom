"use server";

import { redirect } from "next/navigation";
import { PlatformHttpError, platformServer } from "@wb/core/platform/server";
import type { AcceptInvitationResultDTO } from "@wb/types";

export type AcceptState = { error: string | null };

const NOT_VALID = "This invitation link is not valid. Ask the workspace admin for a new one.";

// Accepts the invitation as the signed-in user (`POST /v1/invitations/:token/accept`), then opens the workspace.
// The token only travels in the request path; errors are mapped to a message, never logged with it.
export async function acceptInvitation(token: string): Promise<AcceptState> {
  if (!/^[0-9a-f]{64}$/i.test(token)) return { error: NOT_VALID };
  let slug: string;
  try {
    const p = await platformServer({ client: "ops" });
    ({ workspaceSlug: slug } = await p.post<AcceptInvitationResultDTO>(`/v1/invitations/${encodeURIComponent(token)}/accept`));
  } catch (e) {
    if (e instanceof PlatformHttpError) {
      if (e.status === 404) return { error: NOT_VALID };
      return { error: e.status === 401 ? "Your session ended. Sign in again to accept." : e.message };
    }
    return { error: "Could not accept the invitation. Try again." };
  }
  redirect(`/${encodeURIComponent(slug)}`);
}
