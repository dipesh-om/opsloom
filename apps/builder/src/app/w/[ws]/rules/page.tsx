import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { RulesList } from "@/components/rules/rules-list";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Rules" };

export default async function RulesRoute({ params }: PageProps<"/w/[ws]/rules">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "rules")) {
    return <NoAccess ws={ws} section="rules" />;
  }
  return <RulesList />;
}
