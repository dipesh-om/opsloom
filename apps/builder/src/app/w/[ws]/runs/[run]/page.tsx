import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { RunView } from "@/components/runs/run-view";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Run" };

export default async function RunRoute({ params }: PageProps<"/w/[ws]/runs/[run]">) {
  const { ws, run } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "runs")) {
    return <NoAccess ws={ws} section="runs" />;
  }
  return <RunView runId={run} />;
}
