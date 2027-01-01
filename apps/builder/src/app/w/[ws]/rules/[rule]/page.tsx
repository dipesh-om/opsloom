import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { RulePage } from "@/components/rules/rule-page";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Rule" };

export default async function RuleRoute({ params }: PageProps<"/w/[ws]/rules/[rule]">) {
  const { ws, rule } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "rules")) {
    return <NoAccess ws={ws} section="rules" />;
  }
  return <RulePage ruleId={rule} />;
}
