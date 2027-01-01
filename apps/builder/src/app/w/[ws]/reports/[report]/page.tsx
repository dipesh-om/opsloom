import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { ReportDesigner } from "@/components/reports/designer";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Report" };

export default async function ReportRoute({ params }: PageProps<"/w/[ws]/reports/[report]">) {
  const { ws, report } = await params;
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "reports")) {
    return <NoAccess ws={ws} section="reports" />;
  }
  return <ReportDesigner reportId={report} />;
}
