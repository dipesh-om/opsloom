"use client";

// Settings > Access overview (SP1-08): which role holds what on every module, table and workflow, read from the
// same grants endpoints the objects' own access screens use. Read-only: each row links to the screen that edits it,
// and each table cell opens the "View as" preview of that role. Names and keys came over the wire: React text only.
import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ShieldIcon } from "lucide-react";
import type { AccessOverviewDTO, ModuleAccessGrant, ModuleDTO, RoleDTO, TableAccessGrant, WorkflowAccess, WorkflowSummaryDTO } from "@wb/types";
import { adminOrigin, adminUrl } from "@wb/core/urls";
import { tk } from "@wb/core/table-grid/keys";
import { eyebrowClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { describeError } from "@/lib/errors";
import { FULL_ACCESS_CELL, fullAccessCell, isFullAccessRole, moduleAccessHref, moduleCell, tableAccessHref, tableCell, workflowAccessHref, workflowCell, type AccessCell } from "@/lib/access-overview";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { NoAccess, SettingsTabs } from "./shared";

const LINK = "inline-flex min-h-11 items-center underline-offset-4 hover:underline sm:min-h-0";

function CellText({ cell }: { cell: AccessCell | null }) {
  if (!cell) return <span className="text-muted-foreground">none</span>;
  return (
    <span className={cn(cell.inherited && "italic")}>
      {cell.text}
      {cell.scoped && <span className="text-muted-foreground"> (limited)</span>}
      {cell.inherited && <span className="text-muted-foreground"> (module default)</span>}
      {cell.overrides && <span className="text-muted-foreground"> (overrides module default)</span>}
    </span>
  );
}

export function AccessOverviewPage() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const allowed = can("manage_access");
  const crumbs = [{ label: "Settings", href: `${base}/settings/access` }, { label: "Access overview" }];

  const roles = useQuery({ queryKey: tk.roles(wsId), enabled: allowed, queryFn: () => platform.get<RoleDTO[]>(`/v1/workspaces/${wsId}/roles`) });
  const modules = useQuery({ queryKey: qk.modules(wsId), enabled: allowed, queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`) });
  const workflows = useQuery({ queryKey: qk.workflows(wsId), enabled: allowed, queryFn: () => platform.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${wsId}/workflows`) });
  // Platform staff get a link to the console; anyone else gets role null (200), which hides it.
  const staff = useQuery({ queryKey: ["platformMe"], enabled: allowed, retry: false, queryFn: () => platform.get<{ role: string | null }>("/v1/platform/me") });

  const mods = modules.data ?? [];
  const tables = mods.flatMap((m) => m.tables.map((t) => ({ ...t, moduleName: m.name })));
  const flows = (workflows.data ?? []).filter((w) => !w.archivedAt);

  // One read for every grant of the workspace (SP1-08c), the same rows the objects' own access screens read one by one.
  // Always refetched on opening, so an edit made on an object's screen shows here.
  const grants = useQuery({ queryKey: qk.accessOverview(wsId), enabled: allowed, refetchOnMount: "always", queryFn: () => platform.get<AccessOverviewDTO>(`/v1/workspaces/${wsId}/access-overview`) });
  const moduleGrants = new Map<string, ModuleAccessGrant[]>();
  const tableGrants = new Map<string, TableAccessGrant[]>();
  const flowGrants = new Map<string, WorkflowAccess[]>();
  const push = <T,>(m: Map<string, T[]>, k: string, v: T) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const g of grants.data?.moduleGrants ?? []) push(moduleGrants, g.moduleId, g);
  for (const g of grants.data?.tableGrants ?? []) push(tableGrants, g.tableId, g);
  for (const g of grants.data?.workflowGrants ?? []) push(flowGrants, g.workflowId, g);
  // transitions that carry a hub scope (SP-CB-06), by key: the rule itself is on the workflow's access screen
  const hubKeys = new Map<string, string[]>();
  for (const h of grants.data?.hubScopes ?? []) push(hubKeys, h.workflowId, h.transitionKey);

  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="the access overview" needs="Manage access" />
      </>
    );
  }

  const baseFailed = roles.isError || modules.isError || workflows.isError || grants.isError;
  const loading = roles.isPending || modules.isPending || workflows.isPending || grants.isPending;
  const roleList = [...(roles.data ?? [])].sort((a, b) => a.position - b.position);
  const consoleHref = staff.data?.role && adminOrigin() ? adminUrl(`/workspaces/${wsId}`) : null;

  return (
    <>
      <PageHeader
        crumbs={crumbs}
        actions={
          consoleHref ? (
            <Button asChild variant="outline" size="sm" className="min-h-11 sm:min-h-0">
              <a href={consoleHref} target="_blank" rel="noopener noreferrer">Open in platform console</a>
            </Button>
          ) : undefined
        }
      />
      <SettingsTabs />
      <p className="border-b bg-muted/50 px-4 py-1.5 text-xs text-muted-foreground">
        What each role may do on each object. Read-only: open an object to change its access. A table cell opens that role&apos;s &quot;View as&quot; preview.
      </p>
      {loading ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : baseFailed ? (
        <EmptyState icon={<ShieldIcon />} title="Couldn't load the access overview" description={describeError(roles.error ?? modules.error ?? workflows.error ?? grants.error).title} action={<Button variant="outline" size="sm" className="min-h-11 sm:min-h-0" onClick={() => [roles, modules, workflows, grants].forEach((q) => q.isError && void q.refetch())}>Retry</Button>} />
      ) : mods.length === 0 && flows.length === 0 ? (
        <EmptyState icon={<ShieldIcon />} title="Nothing to show yet" description="Create a module, a table or a workflow first." />
      ) : (
        <div className="grid gap-2 p-4">
          <p className="text-sm text-muted-foreground" role="status" data-testid="access-overview-status">
            {`${roleList.length} roles, ${mods.length} modules, ${tables.length} tables, ${flows.length} workflows.`}
          </p>
          <Table aria-label="Access by role and object" data-testid="access-overview-table" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Access by role and object, scrollable" }}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="sticky left-0 z-10 min-w-40 bg-muted">Object</TableHead>
                {roleList.map((r) => (
                  <TableHead key={r.key} scope="col" className="min-w-32">{r.name}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              <Section label="Modules" cols={roleList.length} />
              {mods.map((m) => {
                return (
                  <TableRow key={m.id} data-testid={`access-module-${m.key}`}>
                    <TableCell className="sticky left-0 z-10 bg-background font-medium">
                      <Link href={moduleAccessHref(base, m.id)} className={LINK} aria-label={`${m.name}: open module access`}>{m.name}</Link>
                    </TableCell>
                    {roleList.map((r) => (
                      <TableCell key={r.key} className="whitespace-normal">
                        <CellText cell={isFullAccessRole(r.key) ? FULL_ACCESS_CELL : moduleCell(moduleGrants.get(m.id)?.find((g) => g.roleKey === r.key))} />
                      </TableCell>
                    ))}
                  </TableRow>
                );
              })}
              <Section label="Tables" cols={roleList.length} />
              {tables.map((t) => {
                const own = tableGrants.get(t.id);
                const modDefault = moduleGrants.get(t.moduleId);
                return (
                  <TableRow key={t.id} data-testid={`access-table-${t.key}`}>
                    <TableCell className="sticky left-0 z-10 bg-background font-medium">
                      <Link href={tableAccessHref(base, t.id)} className={LINK} aria-label={`${t.name}: open table access`}>{t.name}</Link>
                      <span className="block text-xs font-normal text-muted-foreground">{t.moduleName}</span>
                    </TableCell>
                    {roleList.map((r) => {
                      const inheritedGrant = modDefault?.find((g) => g.roleKey === r.key);
                      return (
                        <TableCell key={r.key} className="whitespace-normal">
                          <Link href={tableAccessHref(base, t.id, r.key)} className={LINK} aria-label={`View ${t.name} as ${r.name}`}>
                            <CellText cell={isFullAccessRole(r.key) ? FULL_ACCESS_CELL : tableCell(own?.find((g) => g.roleKey === r.key), inheritedGrant)} />
                          </Link>
                        </TableCell>
                      );
                    })}
                  </TableRow>
                );
              })}
              <Section label="Workflows" cols={roleList.length} />
              {flows.map((w) => (
                <TableRow key={w.id} data-testid={`access-workflow-${w.key}`}>
                  <TableCell className="sticky left-0 z-10 bg-background font-medium">
                    <Link href={workflowAccessHref(base, w.id)} className={LINK} aria-label={`${w.name}: open workflow access`}>{w.name}</Link>
                    {hubKeys.has(w.id) && <p className="font-normal text-muted-foreground" data-testid={`access-hub-${w.key}`}>{`Hub scope on: ${hubKeys.get(w.id)!.join(", ")}`}</p>}
                  </TableCell>
                  {roleList.map((r) => (
                    <TableCell key={r.key} className="whitespace-normal">
                      <CellText cell={isFullAccessRole(r.key) ? fullAccessCell(hubKeys.has(w.id)) : workflowCell(flowGrants.get(w.id)?.find((g) => g.roleKey === r.key))} />
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}

function Section({ label, cols }: { label: string; cols: number }) {
  return (
    <TableRow className="bg-muted/30 hover:bg-muted/30">
      <TableCell colSpan={cols + 1} className={cn("sticky left-0", eyebrowClass)}>{label}</TableCell>
    </TableRow>
  );
}
