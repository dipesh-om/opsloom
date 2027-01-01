import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@wb/ui/components/button";
import { getUser } from "@wb/core/server";
import { PlatformHttpError, platformServer } from "@wb/core/platform/server";
import { AuthCard } from "@wb/core/auth/auth-card";
import type { InvitationPreviewDTO } from "@wb/types";
import { AcceptButton } from "./accept-button";

export const metadata: Metadata = { title: "Invitation" };

const DEAD: Record<Exclude<InvitationPreviewDTO["state"], "pending">, string> = {
  expired: "This invitation has expired. Ask the workspace admin for a new one.",
  revoked: "This invitation was revoked. Ask the workspace admin for a new one.",
  accepted: "This invitation was already accepted.",
};

async function preview(token: string): Promise<InvitationPreviewDTO | null> {
  if (!/^[0-9a-f]{64}$/i.test(token)) return null;
  try {
    return await (await platformServer({ client: "ops" })).get<InvitationPreviewDTO>(`/v1/invitations/${encodeURIComponent(token)}`);
  } catch (e) {
    if (e instanceof PlatformHttpError && e.status === 404) return null;
    throw e;
  }
}

// Public page (see proxy.ts): an invitee sees the invite before signing in. Signed in as the invited address → Accept
// joins the workspace; signed out → sign in and come back here (`next`); another account → say so and offer sign-out.
export default async function InvitePage({ params }: PageProps<"/invite/[token]">) {
  const { token } = await params;
  const [invite, user] = await Promise.all([preview(token), getUser()]);
  const back = `/invite/${token}`;

  if (!invite || invite.state !== "pending") {
    return (
      <AuthCard appName="Opsloom" title="Invitation">
        <p role="status" className="text-sm text-muted-foreground">
          {invite ? DEAD[invite.state as keyof typeof DEAD] : "This invitation link is not valid. Ask the workspace admin for a new one."}
        </p>
        <Button asChild variant="outline" className="mt-4 w-full">
          <Link href="/">Go to your workspaces</Link>
        </Button>
      </AuthCard>
    );
  }

  const mismatch = user && (user.email ?? "").toLowerCase() !== invite.email.toLowerCase();
  return (
    <AuthCard appName="Opsloom" title={`Join ${invite.workspaceName}`} tagline={`Invited as ${invite.roleNames.join(", ") || invite.role}`}>
      <p className="mb-4 text-sm text-muted-foreground">
        {invite.inviterName ? `${invite.inviterName} invited ` : "Invitation for "}
        <strong className="text-foreground">{invite.email}</strong>.
      </p>
      {!user ? (
        <Button asChild className="w-full">
          <Link href={`/login?next=${encodeURIComponent(back)}`}>Sign in to accept</Link>
        </Button>
      ) : mismatch ? (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-destructive">
            You are signed in as {user.email}, but this invitation is for {invite.email}. Sign in with that address to accept it.
          </p>
          <form action="/auth/signout" method="post">
            <input type="hidden" name="next" value={back} />
            <Button type="submit" variant="outline" className="w-full">
              Sign out
            </Button>
          </form>
        </div>
      ) : (
        <AcceptButton token={token} />
      )}
    </AuthCard>
  );
}
