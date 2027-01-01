import * as React from "react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarProvider,
  SidebarRail,
} from "@wb/ui/components/sidebar";
import { FocusMainOnNavigate } from "./focus-main";

/**
 * The app frame both apps use (spec §8.1): a shadcn Sidebar + the page area. Render it from the workspace
 * layout (a server component) with `defaultOpen` read from the `sidebar_state` cookie via
 * `readSidebarOpen()` from `@wb/core/server/sidebar`, so the first paint already has the right width and the
 * sidebar never flashes. Layouts persist across navigations, so the sidebar is never remounted.
 *
 * ```tsx
 * <AppShell defaultOpen={await readSidebarOpen()} sidebar={<OpsSidebar … />}>{children}</AppShell>
 * ```
 *
 * `banner` renders above the page content inside the scrolling area (a suspended-workspace or break-glass notice,
 * Track X): the main area is never a fixed-height full-viewport region without a header slot.
 */
export function AppShell({
  defaultOpen,
  sidebar,
  banner,
  children,
}: {
  defaultOpen: boolean;
  sidebar: React.ReactNode;
  banner?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <SidebarProvider defaultOpen={defaultOpen} className="h-dvh min-h-0 overflow-hidden">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:shadow-md focus:ring-[3px] focus:ring-ring focus:outline-none"
      >
        Skip to content
      </a>
      <FocusMainOnNavigate />
      {sidebar}
      <SidebarInset id="main" tabIndex={-1} className="min-h-0 min-w-0 overflow-y-auto outline-none">
        {banner}
        {children}
      </SidebarInset>
    </SidebarProvider>
  );
}

/** The sidebar frame: header (workspace switcher), scrolling content (nav), footer (collapse etc.). */
export function AppSidebar({
  header,
  footer,
  children,
}: {
  header: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Sidebar collapsible="icon" data-testid="app-sidebar">
      <SidebarHeader className="p-2 pb-1">{header}</SidebarHeader>
      <SidebarContent className="gap-0">{children}</SidebarContent>
      {footer && <SidebarFooter className="border-t border-sidebar-border p-2">{footer}</SidebarFooter>}
      <SidebarRail />
    </Sidebar>
  );
}
