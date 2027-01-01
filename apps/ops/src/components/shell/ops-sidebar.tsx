"use client";

import { tableCount, tasksBadge, waitingWords } from "./task-counts";
import * as React from "react";
import Link from "next/link";
import { waitingHref } from "@/components/table/waiting-filter";
import { usePathname } from "next/navigation";
import { ArrowUpRightIcon, BarChart3Icon, BellIcon, ChevronRightIcon, ClockAlertIcon, HistoryIcon, HomeIcon, KeyRoundIcon, ListTodoIcon, Table2Icon, UsersIcon } from "lucide-react";
import { ErrorState } from "@wb/ui/blocks/error-state";
import type { ModuleDTO, TableSummaryDTO } from "@wb/types";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@wb/ui/components/collapsible";
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@wb/ui/components/sidebar";
import { AppSidebar } from "@wb/core/shell/app-shell";
import { ModuleIcon } from "@wb/core/shell/icons";
import { modulesByPosition } from "@wb/core/shell/module-default";
import { SidebarFooterNav } from "@wb/core/shell/sidebar-footer-nav";
import { SidebarNavItem } from "@wb/core/shell/sidebar-nav";
import { WorkspaceSwitcher } from "@wb/core/shell/workspace-switcher";
import type { ShellUser, ShellWorkspace } from "@wb/core/shell/types";
import { useMyReports } from "@wb/core/reports/use-report";
import { builderUrl } from "@wb/core/urls";
import { workspaceSegment } from "@wb/core/types/tenancy";
import { CommandPalette } from "./command-palette";
import { NavNotifications } from "@wb/core/shell/nav-notifications";
import { useNavState } from "./nav-state";
import { useModules, useTaskCounts } from "./use-workspace-data";
import { useOps } from "@/components/ops-context";
import { canOpenTeam } from "@/components/team/team";
import { canOpenMigrationOverdue } from "@/components/migration/overdue-access";

function TableLink({ base, table, tasks, hasMore }: { base: string; table: TableSummaryDTO; tasks: number; hasMore: boolean }) {
  const pathname = usePathname();
  const { isMobile, setOpenMobile } = useSidebar();
  const href = `${base}/t/${table.id}`;
  return (
    <SidebarMenuSubItem className="relative">
      <SidebarMenuSubButton asChild isActive={pathname === href || pathname.startsWith(`${href}/`)} className={tasks > 0 ? "pr-12" : undefined}>
        <Link href={href} onClick={() => isMobile && setOpenMobile(false)}>
          <Table2Icon />
          <span title={table.name} className="min-w-0 truncate">{table.name}</span>
        </Link>
      </SidebarMenuSubButton>
      {/* its own link, beside the name's (never nested): the table with the "Waiting on me" filter on */}
      {tasks > 0 && (
        <Link
          href={waitingHref(href)}
          data-testid="table-waiting"
          aria-label={`${waitingWords(tasks, hasMore)} waiting on you in ${table.name}`}
          title="Show the rows waiting on you"
          onClick={() => isMobile && setOpenMobile(false)}
          className="absolute top-1/2 right-1 flex h-5 min-w-5 -translate-y-1/2 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-medium tabular-nums text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:right-[-4px] pointer-coarse:after:h-7 pointer-coarse:after:w-12 pointer-coarse:after:-translate-y-1/2 pointer-coarse:after:content-['']"
        >
          {tableCount(tasks, hasMore)}
        </Link>
      )}
    </SidebarMenuSubItem>
  );
}

/** Modules → tables, each module collapsible; the open/closed state is remembered per workspace in localStorage. */
function ModuleNav({
  workspaceId,
  base,
  modules,
  tasksByTable,
  hasMore,
  failed,
  retrying,
  onRetry,
}: {
  workspaceId: string;
  base: string;
  modules: ModuleDTO[];
  tasksByTable: Record<string, number>;
  hasMore: boolean;
  failed: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  const pathname = usePathname();
  const { isMobile, setOpenMobile } = useSidebar();
  const [openState, setOpen] = useNavState(workspaceId);

  if (modules.length === 0 && !failed) return null;
  if (modules.length === 0)
    return (
      <SidebarGroup>
        <SidebarGroupLabel>Modules</SidebarGroupLabel>
        <ErrorState variant="inline" className="px-2" title="Couldn't load modules" onRetry={onRetry} retrying={retrying} />
      </SidebarGroup>
    );
  return (
    <SidebarGroup>
      <SidebarGroupLabel>Modules</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {modulesByPosition(modules).map((m, i) => {
              const waiting = m.tables.reduce((n, t) => n + (tasksByTable[t.id] ?? 0), 0);
              const open = openState[m.id] !== false;
              const overview = `${base}/m/${m.id}`;
              return (
                <Collapsible key={m.id} asChild open={open} onOpenChange={(o) => setOpen(m.id, o)} className="group/collapsible">
                  <SidebarMenuItem>
                    <CollapsibleTrigger asChild>
                      <SidebarMenuButton tooltip={m.name}>
                        <ModuleIcon icon={m.icon} color={m.color} index={i} />
                        <span title={m.name} className="min-w-0 flex-1 truncate">{m.name}</span>
                        {/* in the row, before the chevron: an absolute badge sat on the chevron, and a wider count on the name */}
                        {waiting > 0 && !open && (
                          <>
                            <span data-testid="module-waiting" aria-hidden className="flex group-data-[collapsible=icon]:hidden h-5 min-w-5 shrink-0 items-center justify-center rounded-md px-1 text-xs font-medium tabular-nums text-sidebar-foreground">
                              {tableCount(waiting, hasMore)}
                            </span>
                            <span className="sr-only">{waitingWords(waiting, hasMore)} waiting</span>
                          </>
                        )}
                        <ChevronRightIcon className="shrink-0 transition-transform group-data-[state=open]/collapsible:rotate-90" />
                      </SidebarMenuButton>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <SidebarMenuSub>
                        <SidebarMenuSubItem>
                          <SidebarMenuSubButton asChild isActive={pathname === overview}>
                            <Link href={overview} onClick={() => isMobile && setOpenMobile(false)}>
                              <span>Overview</span>
                            </Link>
                          </SidebarMenuSubButton>
                        </SidebarMenuSubItem>
                        {[...m.tables]
                          .sort((a, b) => a.position - b.position)
                          .map((t) => (
                            <TableLink key={t.id} base={base} table={t} tasks={tasksByTable[t.id] ?? 0} hasMore={hasMore} />
                          ))}
                      </SidebarMenuSub>
                    </CollapsibleContent>
                  </SidebarMenuItem>
                </Collapsible>
              );
            })}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

/** "Reports": the reports the reader can view (`my-reports`). Hidden while loading, when the route is absent (404) or when the reader has none. */
function ReportsNav({ workspaceId, base }: { workspaceId: string; base: string }) {
  const { data: reports = [] } = useMyReports(workspaceId);
  if (reports.length === 0) return null;
  return (
    <SidebarGroup>
      <SidebarGroupLabel>Reports</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {reports.map((r) => (
            <SidebarNavItem key={r.id} item={{ title: r.name, href: `${base}/reports/${r.id}`, icon: BarChart3Icon }} />
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

/** The ops shell sidebar (spec §3.1): search, notifications, My tasks, Recent runs, then modules → tables, then Reports. */
export function OpsSidebar({
  workspace,
  workspaces,
  user,
  initialModules,
  canBuild,
}: {
  workspace: ShellWorkspace;
  workspaces: ShellWorkspace[];
  user: ShellUser;
  initialModules?: ModuleDTO[];
  canBuild: boolean;
}) {
  const { role, permissions } = useOps();
  const seg = workspaceSegment(workspace);
  const base = `/${seg}`;
  const modulesQuery = useModules(workspace.id, initialModules);
  const modules = modulesQuery.data ?? [];
  const { data: tasks } = useTaskCounts(workspace.id);
  const builder = builderUrl(`/w/${seg}`);
  const builderLinks = canBuild ? [{ label: "Open builder", href: builder, icon: ArrowUpRightIcon }] : [];

  return (
    <AppSidebar
      header={
        <WorkspaceSwitcher workspace={workspace} workspaces={workspaces} user={user} workspaceHref="/:ws" links={[...builderLinks, { label: "Notification preferences", href: `${base}/notifications`, icon: BellIcon }, { label: "Account security", href: "/account/security", icon: KeyRoundIcon }]} />
      }
      footer={<SidebarFooterNav links={builderLinks} />}
    >
      <nav aria-label="Workspace" className="flex flex-col">
        <SidebarGroup className="pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              <CommandPalette workspaceId={workspace.id} base={base} modules={modules} />
              <NavNotifications workspaceId={workspace.id} userId={user.id} app="ops" />
              <SidebarNavItem item={{ title: "Home", href: base, icon: HomeIcon, exact: true }} />
              <SidebarNavItem item={{ title: "My tasks", href: `${base}/tasks`, icon: ListTodoIcon, badge: tasksBadge(tasks?.total ?? 0, tasks?.floor ?? false) }} />
              <SidebarNavItem item={{ title: "Recent runs", href: `${base}/runs`, icon: HistoryIcon }} />
              {canOpenTeam({ role, permissions }) && <SidebarNavItem item={{ title: "Team", href: `${base}/team`, icon: UsersIcon }} />}
              {canOpenMigrationOverdue({ role, permissions }) && <SidebarNavItem item={{ title: "Overdue at migration", href: `${base}/migration-overdue`, icon: ClockAlertIcon }} />}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <ModuleNav
          workspaceId={workspace.id}
          base={base}
          modules={modules}
          tasksByTable={tasks?.byTable ?? {}}
          hasMore={tasks?.floor ?? false}
          failed={modulesQuery.isError}
          retrying={modulesQuery.isFetching}
          onRetry={() => void modulesQuery.refetch()}
        />
        <ReportsNav workspaceId={workspace.id} base={base} />
      </nav>
    </AppSidebar>
  );
}
