import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { RunsTable } from "@/components/runs/runs-table";
import { runFiltersFromParams } from "@/components/runs/runs-filters";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Runs" };

export default async function RunsRoute({ params, searchParams }: PageProps<"/w/[ws]/runs">) {
  const { ws } = await params;
  const query = await searchParams;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "runs")) {
    return <NoAccess ws={ws} section="runs" />;
  }
  // The filters live in the URL: the table renders what the address says.
  return <RunsTable filters={runFiltersFromParams(query)} />;
}
