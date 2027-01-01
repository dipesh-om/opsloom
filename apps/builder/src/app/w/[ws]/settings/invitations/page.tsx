import type { Metadata } from "next";
import { InvitationsPage } from "@/components/settings/invitations-page";

export const metadata: Metadata = { title: "Invitations" };

// The page gates itself on its permission (a NoAccess state); the server checks every request regardless.
export default function InvitationsPageRoute() {
  return <InvitationsPage />;
}
