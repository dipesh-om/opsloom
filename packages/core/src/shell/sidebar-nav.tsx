"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronRightIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@wb/ui/components/collapsible";
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@wb/ui/components/sidebar";
import { cn } from "@wb/ui/lib/utils";
import { ModuleIcon } from "./icons";
import type { NavGroup, NavItem } from "./types";

export function isNavItemActive(item: NavItem, pathname: string): boolean {
  const match = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);
  if (item.exact) return pathname === item.href || (item.activePrefixes ?? []).some(match);
  return match(item.href) || (item.activePrefixes ?? []).some(match);
}

function ItemIcon({ item, index }: { item: NavItem; index?: number }) {
  if (item.icon) return <item.icon />;
  // `emoji` holds a module's `icon` text: an allow-listed lucide name, an emoji, or neither (→ the default grid icon in a colour).
  return <ModuleIcon icon={item.emoji} color={item.color} index={index} />;
}

/** One sidebar link (icon, title, badge/dot), active by path. Closes the mobile sheet on click. */
export function SidebarNavItem({ item, index }: { item: NavItem; index?: number }) {
  const pathname = usePathname();
  const { isMobile, setOpenMobile } = useSidebar();
  const active = isNavItemActive(item, pathname);
  const content = (
    <>
      <ItemIcon item={item} index={index} />
      <span>{item.title}</span>
    </>
  );
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} tooltip={item.title}>
        {item.external ? (
          <a href={item.href} aria-current={active ? "page" : undefined}>{content}</a>
        ) : (
          <Link href={item.href} aria-current={active ? "page" : undefined} onClick={() => isMobile && setOpenMobile(false)}>
            {content}
          </Link>
        )}
      </SidebarMenuButton>
      {item.badge !== undefined && item.badge !== null && item.badge !== 0 && item.badge !== "" ? (
        <SidebarMenuBadge className="text-xs font-medium text-sidebar-foreground/80">{item.badge}</SidebarMenuBadge>
      ) : item.dot ? (
        <span
          aria-label="Has tasks"
          className="pointer-events-none absolute top-1/2 right-2 size-1.5 -translate-y-1/2 rounded-full bg-primary group-data-[collapsible=icon]:hidden"
        />
      ) : null}
    </SidebarMenuItem>
  );
}

/** Renders nav groups; collapsible groups get a chevron label (Frappe-style sections). */
export function SidebarNav({ groups, className }: { groups: NavGroup[]; className?: string }) {
  return (
    <>
      {groups.map((group) =>
        group.collapsible && group.label ? (
          <Collapsible key={group.id} defaultOpen={group.defaultOpen ?? true} className={cn("group/collapsible", className)}>
            <SidebarGroup>
              <SidebarGroupLabel asChild>
                <CollapsibleTrigger className="w-full gap-1 hover:text-sidebar-foreground">
                  <ChevronRightIcon className="size-3! transition-transform group-data-[state=open]/collapsible:rotate-90" />
                  <span className="truncate">{group.label}</span>
                </CollapsibleTrigger>
              </SidebarGroupLabel>
              <CollapsibleContent>
                <SidebarGroupContent>
                  <SidebarMenu>
                    {group.items.map((item, i) => (
                      <SidebarNavItem key={item.href} item={item} index={i} />
                    ))}
                  </SidebarMenu>
                </SidebarGroupContent>
              </CollapsibleContent>
            </SidebarGroup>
          </Collapsible>
        ) : (
          <SidebarGroup key={group.id} className={className}>
            {group.label && <SidebarGroupLabel>{group.label}</SidebarGroupLabel>}
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item, i) => (
                  <SidebarNavItem key={item.href} item={item} index={i} />
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ),
      )}
    </>
  );
}
