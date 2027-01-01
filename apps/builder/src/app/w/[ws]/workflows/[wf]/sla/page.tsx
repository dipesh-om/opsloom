import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { SlaPanel } from "@/components/workflow/sla-panel";
import { slaFiltersFromParams } from "@/components/workflow/sla";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Workflow SLA" };

export default async function WorkflowSlaRoute({ params, searchParams }: PageProps<"/w/[ws]/workflows/[wf]/sla">) {
  const { ws, wf } = await params;
  const query = await searchParams;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "workflows")) {
    return <NoAccess ws={ws} section="workflows" />;
  }
  // The filters live in the URL: the panel renders what the address says.
  return <SlaPanel workflowId={wf} filters={slaFiltersFromParams(query)} />;
}
