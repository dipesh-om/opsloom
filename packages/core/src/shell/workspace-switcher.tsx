"use client";

import * as React from "react";
import Link from "next/link";
import { CheckIcon, ChevronsUpDownIcon, LayoutGridIcon, LogOutIcon, ShieldCheckIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@wb/ui/components/dropdown-menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@wb/ui/components/sidebar";
import { cn } from "@wb/ui/lib/utils";
import { useAdminConsoleHref } from "./admin-console-link";
import { workspaceSegment } from "../types/tenancy";
import type { NavIcon, ShellUser, ShellWorkspace } from "./types";

const LOGO_COLORS = [
  "bg-primary text-primary-foreground",
  "bg-success-subtle text-success-foreground",
  "bg-warning-subtle text-warning-foreground",
  "bg-danger-subtle text-danger-foreground",
  "bg-info-subtle text-info-foreground",
  "bg-accent-2-subtle text-accent-2-foreground",
];

function logoColor(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return LOGO_COLORS[h % LOGO_COLORS.length];
}

export function WorkspaceLogo({ workspace, className }: { workspace: Pick<ShellWorkspace, "id" | "name">; className?: string }) {
  return (
    <span
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md text-[13px] font-semibold",
        logoColor(workspace.id),
        className,
      )}
    >
      {workspace.name.charAt(0).toUpperCase()}
    </span>
  );
}

function useAdminConsoleLink(userId: string): SwitcherLink | null {
  const href = useAdminConsoleHref(userId);
  return href ? { label: "Admin console", href, icon: ShieldCheckIcon, external: true } : null;
}

export type SwitcherLink = { label: string; href: string; icon?: NavIcon; external?: boolean };

/**
 * Sidebar header (Frappe's "CRM ▾"): workspace logo, workspace name, user name. The menu switches workspace,
 * links to the other app / the workspace picker and signs out.
 */
export function WorkspaceSwitcher({
  workspace,
  workspaces,
  user,
  workspaceHref,
  links = [],
  allWorkspacesHref = "/",
}: {
  workspace: ShellWorkspace;
  workspaces: ShellWorkspace[];
  user: ShellUser;
  /** Href template for a workspace; `:ws` is replaced by its slug (or id). e.g. "/w/:ws" or "/:ws". */
  workspaceHref: string;
  /** Extra links (e.g. "Open builder"). */
  links?: SwitcherLink[];
  allWorkspacesHref?: string;
}) {
  const adminLink = useAdminConsoleLink(user.id);
  const allLinks = adminLink ? [...links, adminLink] : links;
  const userName = user.full_name || user.email || "Account";
  const hrefFor = (ws: ShellWorkspace) => workspaceHref.replace(":ws", encodeURIComponent(workspaceSegment(ws)));

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size="lg"
              className="h-11 gap-2 px-1.5 data-[state=open]:bg-sidebar-accent group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-0.5!"
              data-testid="workspace-switcher"
            >
              <WorkspaceLogo workspace={workspace} />
              <span className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate text-sm font-semibold text-sidebar-accent-foreground">{workspace.name}</span>
                <span className="truncate text-xs text-sidebar-foreground/80">{userName}</span>
              </span>
              <ChevronsUpDownIcon className="ml-auto size-3.5! text-sidebar-foreground/80" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="min-w-60 rounded-lg"
            side="bottom"
            align="start"
            sideOffset={4}
          >
            <DropdownMenuLabel className="truncate text-xs font-normal text-muted-foreground">{user.email}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs text-muted-foreground">Workspaces</DropdownMenuLabel>
            <DropdownMenuGroup>
              {workspaces.map((ws) => (
                <DropdownMenuItem key={ws.id} asChild className="gap-2">
                  <Link href={hrefFor(ws)}>
                    <WorkspaceLogo workspace={ws} className="size-5 rounded-sm text-xs" />
                    <span className="flex-1 truncate">{ws.name}</span>
                    {ws.id === workspace.id && <CheckIcon className="size-4" />}
                  </Link>
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem asChild className="gap-2">
                <Link href={allWorkspacesHref}>
                  <LayoutGridIcon className="size-4" />
                  All workspaces
                </Link>
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            {allLinks.map((l) => (
              <DropdownMenuItem key={l.href} asChild className="gap-2">
                <a href={l.href} data-testid={l.label === "Admin console" ? "admin-console-link" : undefined}>
                  {l.icon && <l.icon className="size-4" />}
                  {l.label}
                </a>
              </DropdownMenuItem>
            ))}
            {allLinks.length > 0 && <DropdownMenuSeparator />}
            <form action="/auth/signout" method="post">
              <DropdownMenuItem asChild className="w-full gap-2">
                <button type="submit">
                  <LogOutIcon className="size-4" />
                  Sign out
                </button>
              </DropdownMenuItem>
            </form>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
