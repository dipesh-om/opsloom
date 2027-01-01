import type { Metadata } from "next";
import { WorkspacePage } from "@/components/settings/workspace-page";

export const metadata: Metadata = { title: "Workspace settings" };

// The page gates itself on its permission (a NoAccess state); the server checks every request regardless.
export default function WorkspacePageRoute() {
  return <WorkspacePage />;
}
