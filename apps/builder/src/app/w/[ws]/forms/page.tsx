import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { FormsLibrary } from "@/components/formbuilder/forms-library";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Forms" };

export default async function FormsRoute({ params }: PageProps<"/w/[ws]/forms">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "forms")) {
    return <NoAccess ws={ws} section="forms" />;
  }
  return <FormsLibrary />;
}
