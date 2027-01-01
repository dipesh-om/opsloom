import { Suspense } from "react";
import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { ConnectionsPage } from "@/components/connections/connections-page";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Data sources" };

export default async function ConnectionsRoute({ params }: PageProps<"/w/[ws]/connections">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  // The list needs view_inflow_runs or manage_inflow (02 §3); writes need manage_inflow and the page hides them without it.
  if (!canOpen(permissions, "connections")) {
    return <NoAccess ws={ws} section="connections" />;
  }
  // The client page reads the OAuth landing params with useSearchParams, so it sits in a Suspense boundary.
  return (
    <Suspense fallback={<p className="p-4 text-sm text-muted-foreground">Loading connections…</p>}>
      <ConnectionsPage />
    </Suspense>
  );
}
