import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { NoAccess } from "@/components/no-access";
import { TableDesigner } from "@/components/tables/designer";
import { tableAccess } from "@/lib/nav";
import { parseTab } from "@/lib/table-tabs";

export const metadata: Metadata = { title: "Table" };

export default async function TableRoute({ params, searchParams }: PageProps<"/w/[ws]/tables/[table]">) {
  const { ws, table } = await params;
  const { tab } = await searchParams;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  const parsed = parseTab(tab);
  // The modules gate opens every tab; an inflow permission opens the Inflow tab alone (the server still asks for `view` on the table).
  const access = tableAccess(permissions, parsed);
  if (!access) {
    return <NoAccess ws={ws} section="modules" />;
  }
  return <TableDesigner tableId={table} tab={parsed} inflowOnly={access === "inflow"} />;
}
