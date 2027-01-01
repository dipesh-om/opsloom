"use client";

import * as React from "react";
import { MoonIcon, PaletteIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, SunIcon } from "lucide-react";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@wb/ui/components/sidebar";
import { usePalette } from "@wb/ui/blocks/palette";
import { useThemeToggle } from "@wb/ui/blocks/theme-toggle";
import type { NavIcon } from "./types";

export type FooterLink = { label: string; href: string; icon: NavIcon };

/** Sidebar footer: links to the other app, dark-mode toggle, the colour choice (Graphite or Violet) and Frappe's "Collapse" button. */
export function SidebarFooterNav({ links = [] }: { links?: FooterLink[] }) {
  const { state, toggleSidebar, isMobile } = useSidebar();
  const theme = useThemeToggle();
  const palette = usePalette();
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);
  const collapsed = state === "collapsed";
  // names what a click switches to, like the dark-mode item; `mounted` keeps the first render equal to the server's
  const paletteLabel = mounted && palette.palette === "violet" ? "Graphite colours" : "Violet colours";

  return (
    <SidebarMenu>
      {links.map((l) => (
        <SidebarMenuItem key={l.href}>
          <SidebarMenuButton asChild tooltip={l.label}>
            <a href={l.href}>
              <l.icon />
              <span>{l.label}</span>
            </a>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
      <SidebarMenuItem>
        <SidebarMenuButton tooltip={theme.isDark ? "Light mode" : "Dark mode"} onClick={theme.toggle}>
          {/* Theme is only known after hydration; render a stable icon until then. */}
          {mounted && theme.isDark ? <SunIcon /> : <MoonIcon />}
          <span>{mounted && theme.isDark ? "Light mode" : "Dark mode"}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <SidebarMenuItem>
        <SidebarMenuButton tooltip={paletteLabel} onClick={palette.toggle} data-testid="palette-toggle">
          <PaletteIcon />
          <span>{paletteLabel}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      {!isMobile && (
        <SidebarMenuItem>
          <SidebarMenuButton tooltip={collapsed ? "Expand" : "Collapse"} onClick={toggleSidebar} data-testid="sidebar-collapse">
            {collapsed ? <PanelLeftOpenIcon /> : <PanelLeftCloseIcon />}
            <span>Collapse</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
    </SidebarMenu>
  );
}
