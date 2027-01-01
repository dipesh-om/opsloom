import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { ReportsList } from "@/components/reports/reports-list";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Reports" };

export default async function ReportsRoute({ params }: PageProps<"/w/[ws]/reports">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "reports")) {
    return <NoAccess ws={ws} section="reports" />;
  }
  return <ReportsList />;
}
