"use client";

import * as React from "react";
import {
  ArrowUpRightIcon,
  BlocksIcon,
  CableIcon,
  FileTextIcon,
  HomeIcon,
  KeyRoundIcon,
  PlayIcon,
  PlugIcon,
  ScaleIcon,
  BarChart3Icon,
  SettingsIcon,
  SquareFunctionIcon,
  WorkflowIcon,
  ZapIcon,
} from "lucide-react";
import { SidebarGroup, SidebarGroupContent, SidebarMenu } from "@wb/ui/components/sidebar";
import { AppSidebar } from "@wb/core/shell/app-shell";
import { NavNotifications } from "@wb/core/shell/nav-notifications";
import { SidebarFooterNav } from "@wb/core/shell/sidebar-footer-nav";
import { SidebarNav } from "@wb/core/shell/sidebar-nav";
import { WorkspaceSwitcher } from "@wb/core/shell/workspace-switcher";
import type { NavGroup, NavIcon, ShellUser, ShellWorkspace } from "@wb/core/shell/types";
import type { MeDTO } from "@wb/core/permissions";
import { opsUrl } from "@wb/core/urls";
import { workspaceSegment } from "@wb/core/types/tenancy";
import { CommandPalette, SearchButton } from "./command-palette";
import { NAV_GROUPS, builderNav, type NavKey } from "@/lib/nav";
import { useLiveWorkspace, useMyWorkspaces } from "@/lib/workspace";

const ICONS: Record<NavKey, NavIcon> = {
  home: HomeIcon,
  modules: BlocksIcon,
  workflows: WorkflowIcon,
  forms: FileTextIcon,
  functions: SquareFunctionIcon,
  rules: ScaleIcon,
  reports: BarChart3Icon,
  integrations: PlugIcon,
  connections: CableIcon,
  runs: PlayIcon,
  events: ZapIcon,
  settings: SettingsIcon,
};

/** Paths that also mark a section active (a table lives under Modules; every settings page under Settings). */
const ACTIVE_PREFIXES: Partial<Record<NavKey, (base: string) => string[]>> = {
  modules: (base) => [`${base}/tables`],
  settings: (base) => [`${base}/settings`],
};

/** The caller's sections (`builderNav`, gated by their MeDTO) under the `NAV_GROUPS` headings; an empty group is left out. */
function sectionGroups(base: string, me: MeDTO): NavGroup[] {
  const nav = builderNav(me, base);
  return NAV_GROUPS.flatMap(({ id, label, keys }) => {
    const items = nav
      .filter((n) => keys.includes(n.key))
      .map(({ key, href, label: title }) => ({ title, href, icon: ICONS[key], exact: key === "home" || undefined, activePrefixes: ACTIVE_PREFIXES[key]?.(base) }));
    return items.length ? [{ id, label, items }] : [];
  });
}

export function BuilderSidebar({
  workspace: initialWorkspace,
  workspaces: initialWorkspaces,
  user,
  permissions,
}: {
  workspace: ShellWorkspace;
  workspaces: ShellWorkspace[];
  user: ShellUser;
  permissions: MeDTO;
}) {
  const workspaces = useMyWorkspaces(user.id, initialWorkspaces);
  const workspace = useLiveWorkspace(user.id, initialWorkspace, initialWorkspaces);
  const seg = workspaceSegment(workspace);
  const base = `/w/${seg}`;
  const ops = opsUrl(`/${seg}`);
  const [searchOpen, setSearchOpen] = React.useState(false);

  return (
    <>
    <AppSidebar
      header={
        <WorkspaceSwitcher
          workspace={workspace}
          workspaces={workspaces}
          user={user}
          workspaceHref="/w/:ws"
          links={[{ label: "Open ops panel", href: ops, icon: ArrowUpRightIcon }, { label: "Account security", href: "/account/security", icon: KeyRoundIcon }]}
        />
      }
      footer={<SidebarFooterNav links={[{ label: "Open ops panel", href: ops, icon: ArrowUpRightIcon }]} />}
    >
      <SidebarGroup className="pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SearchButton onClick={() => setSearchOpen(true)} />
            <NavNotifications workspaceId={workspace.id} userId={user.id} app="builder" />
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      {/* The section links are the only links inside the navigation landmark (switcher and footer sit outside). */}
      <nav aria-label="Builder">
        <SidebarNav groups={sectionGroups(base, permissions)} />
      </nav>
    </AppSidebar>
    <CommandPalette wsId={workspace.id} base={base} me={permissions} open={searchOpen} setOpen={setSearchOpen} />
    </>
  );
}
