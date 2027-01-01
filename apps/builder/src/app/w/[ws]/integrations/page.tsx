import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { ConnectorsPage } from "@/components/integrations/connectors-page";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "API connectors" };

export default async function IntegrationsRoute({ params }: PageProps<"/w/[ws]/integrations">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "integrations")) {
    return <NoAccess ws={ws} section="integrations" />;
  }
  return <ConnectorsPage />;
}
