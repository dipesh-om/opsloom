"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import type { ModuleDTO, TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { cn } from "@wb/ui/lib/utils";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { TABLE_TABS, type TableTab } from "@/lib/table-tabs";
import { useWorkspace } from "@/lib/workspace";
import { ViewAsView } from "@/components/access/view-as-view";
import { AccessTab } from "./access/access-tab";
import { ChecksTab } from "./checks-tab";
import { ColumnsTab } from "./columns/columns-tab";
import { ConfigDataPanel } from "./config-data-panel";
import { DataTab } from "./data-tab";
import { InflowTab } from "./inflow/inflow-tab";
import { WorkflowsTab } from "./workflows-tab";

const TAB_LABELS: Record<TableTab, string> = { columns: "Columns", data: "Data", checks: "Checks", workflows: "Workflows", inflow: "Inflow", access: "Access" };

/** The table designer: header, tab bar (`?tab=`), and the active tab. `inflowOnly`: the reader has an inflow permission but not the modules gate, so only the Inflow tab (no modules crumb). */
export function TableDesigner({ tableId, tab, inflowOnly = false }: { tableId: string; tab: TableTab; inflowOnly?: boolean }) {
  const platform = usePlatform();
  const { wsId, base, can, canEdit, locked } = useWorkspace();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // `?as=` (role:<key> | user:<id>) turns the Access and Data tabs into the read-only "View as" preview (manage_access).
  const asAll = searchParams.getAll("as");
  const as = asAll.length > 1 ? "" : searchParams.get("as"); // repeated `as` = no preview
  const viewing = as !== null && can("manage_access") && (tab === "access" || tab === "data");
  const setAs = (v: string | null) => {
    const next = new URLSearchParams(searchParams.toString());
    if (v === null) next.delete("as");
    else next.set("as", v);
    router.replace(`${pathname}?${next.toString()}`);
  };
  const viewAsButton = can("manage_access") && (
    <div className="mb-3 flex justify-end">
      <Button type="button" variant="outline" size="sm" onClick={() => setAs("")}>
        View as…
      </Button>
    </div>
  );
  const table = useQuery({ queryKey: qk.table(tableId), queryFn: () => platform.get<TableDTO>(`/v1/tables/${tableId}`) });
  // The module's name for the crumb; the same cache as the Modules page, so it is usually already there.
  const modules = useQuery({ queryKey: qk.modules(wsId), retry: false, enabled: !inflowOnly, queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`) });
  const moduleName = modules.data?.find((m) => m.id === table.data?.moduleId)?.name;

  return (
    <>
      <PageHeader
        crumbs={inflowOnly ? [{ label: table.data?.name ?? "Table" }] : [{ label: "Modules", href: `${base}/modules` }, ...(moduleName ? [{ label: moduleName }] : []), { label: table.data?.name ?? "Table" }]}
      />
      <nav aria-label="Table" className="flex gap-1 border-b px-3 sm:px-4">
        {TABLE_TABS.filter((t) => !inflowOnly || t === "inflow").map((t) => (
          <Link
            key={t}
            href={`${base}/tables/${tableId}?tab=${t}`}
            aria-current={t === tab ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm",
              t === tab ? "border-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {TAB_LABELS[t]}
          </Link>
        ))}
      </nav>
      <div className="p-4">
        {table.isPending ? (
          <p className="text-sm text-muted-foreground">Loading table…</p>
        ) : table.isError ? (
          <p className="text-sm text-destructive">{describeError(table.error).title}</p>
        ) : viewing ? (
          <ViewAsView table={table.data} raw={as} onChange={setAs} onClose={() => setAs(null)} />
        ) : tab === "columns" ? (
          <>
            <ColumnsTab table={table.data} canEdit={canEdit("manage_tables")} />
            <div className="mt-6">
              <ConfigDataPanel key={`${table.data.id}:${table.data.dataRole}:${table.data.rowKeyColumnId}`} table={table.data} canEdit={canEdit("manage_tables")} />
            </div>
          </>
        ) : tab === "data" ? (
          <>
            {viewAsButton}
            <DataTab table={table.data} />
          </>
        ) : tab === "checks" ? (
          <ChecksTab table={table.data} canEdit={canEdit("manage_tables")} />
        ) : tab === "workflows" ? (
          <WorkflowsTab table={table.data} canAdd={canEdit("manage_tables") && canEdit("design_workflows")} canEdit={canEdit("manage_tables")} />
        ) : tab === "inflow" ? (
          <InflowTab table={table.data} />
        ) : tab === "access" ? (
          can("manage_access") ? (
            <>
              {viewAsButton}
              <AccessTab key={table.data.id} table={table.data} canEdit={!locked} />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">Changing who can use this table needs the Manage access permission.</p>
          )
        ) : null}
      </div>
    </>
  );
}
