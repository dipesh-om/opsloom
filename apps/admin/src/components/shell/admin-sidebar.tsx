"use client";

import {
  ActivityIcon,
  DatabaseIcon,
  GaugeIcon,
  ClipboardListIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  ListChecksIcon,
  type LucideIcon,
  ShieldCheckIcon,
  UsersIcon,
  BuildingIcon,
  LogOutIcon,
} from "lucide-react";
import { AppSidebar } from "@wb/core/shell/app-shell";
import { SidebarFooterNav } from "@wb/core/shell/sidebar-footer-nav";
import { SidebarNav } from "@wb/core/shell/sidebar-nav";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@wb/ui/components/sidebar";
import type { NavGroup } from "@wb/core/shell/types";
import type { AdminNavItem, AdminNavKey } from "@/lib/nav";

const ICONS: Record<AdminNavKey, LucideIcon> = {
  overview: LayoutDashboardIcon,
  workspaces: BuildingIcon,
  jobs: ListChecksIcon,
  system: ActivityIcon,
  "db-roles": DatabaseIcon,
  limits: GaugeIcon,
  "access-grants": KeyRoundIcon,
  members: UsersIcon,
  audit: ClipboardListIcon,
};

/** The console sidebar: brand header, the role-driven nav from `adminNav(me)`, footer (theme, collapse). */
export function AdminSidebar({ items, roleLabel }: { items: AdminNavItem[]; roleLabel: string }) {
  const groups: NavGroup[] = [
    {
      id: "console",
      items: items.map((i) => ({
        title: i.title,
        href: i.href,
        icon: ICONS[i.key],
        exact: i.exact,
        activePrefixes: i.activePrefixes,
      })),
    },
  ];
  return (
    <AppSidebar
      header={
        <div className="flex items-center gap-2 px-2 py-1.5">
          <ShieldCheckIcon className="size-5 shrink-0" />
          <div className="grid min-w-0 leading-tight group-data-[collapsible=icon]:hidden">
            <span className="truncate text-sm font-semibold">Platform console</span>
            <span className="truncate text-xs text-muted-foreground">{roleLabel}</span>
          </div>
        </div>
      }
      footer={<SidebarFooterNav />}
    >
      <nav aria-label="Console" className="flex flex-col">
        <SidebarNav groups={groups} />
      </nav>
      <form action="/auth/signout" method="post" className="mt-auto">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton type="submit" tooltip="Sign out">
              <LogOutIcon />
              <span>Sign out</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </form>
    </AppSidebar>
  );
}
