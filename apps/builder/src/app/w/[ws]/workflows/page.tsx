import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { WorkflowsList } from "@/components/workflow/workflows-list";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Workflows" };

export default async function WorkflowsRoute({ params }: PageProps<"/w/[ws]/workflows">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "workflows")) {
    return <NoAccess ws={ws} section="workflows" />;
  }
  return <WorkflowsList />;
}
