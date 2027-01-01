import type { Metadata } from "next";
import { MembersPage } from "@/components/settings/members-page";

export const metadata: Metadata = { title: "Members" };

// The page gates itself on its permission (a NoAccess state); the server checks every request regardless.
export default function MembersPageRoute() {
  return <MembersPage />;
}
