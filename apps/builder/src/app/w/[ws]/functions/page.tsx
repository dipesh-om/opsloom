import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { FunctionsList } from "@/components/functions/functions-list";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Functions" };

export default async function FunctionsRoute({ params }: PageProps<"/w/[ws]/functions">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "functions")) {
    return <NoAccess ws={ws} section="functions" />;
  }
  return <FunctionsList />;
}
