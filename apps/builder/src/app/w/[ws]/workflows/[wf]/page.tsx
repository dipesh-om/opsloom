import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { WorkflowBuilder } from "@/components/workflow/builder";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Workflow" };

export default async function WorkflowRoute({ params }: PageProps<"/w/[ws]/workflows/[wf]">) {
  const { ws, wf } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "workflows")) {
    return <NoAccess ws={ws} section="workflows" />;
  }
  return <WorkflowBuilder workflowId={wf} />;
}
