import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { CompareReportPage } from "@/components/rules/compare-report";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Comparison" };

export default async function CompareRoute({ params }: PageProps<"/w/[ws]/rules/compare/[report]">) {
  const { ws, report } = await params;
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "rules")) {
    return <NoAccess ws={ws} section="rules" />;
  }
  return <CompareReportPage reportId={report} />;
}
