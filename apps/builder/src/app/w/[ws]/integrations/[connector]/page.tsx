import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { ConnectorPage } from "@/components/integrations/connector-page";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Connector" };

export default async function ConnectorRoute({ params, searchParams }: PageProps<"/w/[ws]/integrations/[connector]">) {
  const { ws, connector } = await params;
  const { op } = await searchParams;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "integrations")) {
    return <NoAccess ws={ws} section="integrations" />;
  }
  return <ConnectorPage connectorId={connector} initialOp={typeof op === "string" ? op : undefined} />;
}
