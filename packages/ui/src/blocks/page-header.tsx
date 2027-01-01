import * as React from "react";
import Link from "next/link";
import { ChevronLeftIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@wb/ui/components/breadcrumb";
import { MobileSidebarTrigger } from "./mobile-sidebar-trigger";
import { PageHeaderActions } from "./page-header-actions";
import type { ToolbarItem } from "./toolbar";

export type Crumb = {
  label: React.ReactNode;
  /** Omit on the last crumb (the current page). */
  href?: string;
};

export type PageHeaderProps = {
  /** Breadcrumb trail, left to right. The last crumb renders as the current page. */
  crumbs: Crumb[];
  /** Right-aligned actions (buttons, menus). */
  actions?: React.ReactNode;
  /** Actions by priority: low priorities collapse into a "More" menu on a narrow header (DESIGN.md §4.7). Use instead of `actions` for lists of more than one button. */
  actionItems?: ToolbarItem[];
  /** Header widths (px) under which priority 2 / 3 items collapse; the default (720 / 520) suits one or two actions. Raise it for a header with many. */
  actionsCollapseBelow?: Record<2 | 3, number>;
  /** Rendered before the breadcrumbs (after the automatic mobile sidebar trigger). */
  leading?: React.ReactNode;
  /** Collapse the ancestor crumbs to the back arrow below 1024px (not 640px), so a long page name gets their room: for a header whose actions are wide. */
  compactCrumbs?: boolean;
  /** Extra content after the last crumb (e.g. a view switcher or a status pill). */
  children?: React.ReactNode;
  className?: string;
};

/**
 * The 48px page header every page renders (no global top bar): breadcrumbs left, actions right.
 * Server-component safe; pass client components through `leading` / `actions` / `children`.
 */
export function PageHeader({ crumbs, actions, actionItems, actionsCollapseBelow, leading, compactCrumbs, children, className }: PageHeaderProps) {
  // `sm` (640px), or 1024px when the page asks for its name to have the room (the classes are written out so Tailwind sees them).
  const showAbove = compactCrumbs ? "min-[1024px]:inline-flex" : "sm:inline-flex";
  // Below `sm` the ancestor crumbs are hidden; a back link to the nearest one that has an href replaces them.
  const parent = crumbs
    .slice(0, -1)
    .reverse()
    .find((c) => c.href);
  return (
    <header
      data-slot="page-header"
      className={cn(
        "sticky top-0 z-10 flex h-sticky shrink-0 items-center gap-2 border-b bg-background px-3 sm:px-4",
        className,
      )}
    >
      <MobileSidebarTrigger />
      {leading}
      {parent?.href && (
        <Link
          href={parent.href}
          aria-label={typeof parent.label === "string" ? `Back to ${parent.label}` : "Back"}
          title={typeof parent.label === "string" ? `Back to ${parent.label}` : undefined}
          className={cn("-ml-1 inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none pointer-coarse:size-11", compactCrumbs ? "min-[1024px]:hidden" : "sm:hidden")}
        >
          <ChevronLeftIcon className="size-4" />
        </Link>
      )}
      <Breadcrumb className={cn("min-w-0", compactCrumbs && "min-w-16")}>
        <BreadcrumbList className="flex-nowrap text-sm sm:gap-1.5">
          {crumbs.map((crumb, i) => {
            const last = i === crumbs.length - 1;
            return (
              <React.Fragment key={i}>
                <BreadcrumbItem className={cn("min-w-0", last && compactCrumbs && "min-w-16", !last && cn("hidden", showAbove))}>
                  {last ? (
                    <h1 className="contents">
                      <BreadcrumbPage role={undefined} aria-disabled={undefined} className="truncate text-base font-semibold" title={typeof crumb.label === "string" ? crumb.label : undefined}>{crumb.label}</BreadcrumbPage>
                    </h1>
                  ) : !crumb.href ? (
                    <span className="truncate">{crumb.label}</span>
                  ) : (
                    <BreadcrumbLink asChild className="inline-flex min-h-6 items-center truncate">
                      <Link href={crumb.href}>{crumb.label}</Link>
                    </BreadcrumbLink>
                  )}
                </BreadcrumbItem>
                {!last && <BreadcrumbSeparator className={cn("hidden", showAbove)} />}
              </React.Fragment>
            );
          })}
        </BreadcrumbList>
      </Breadcrumb>
      {children}
      {actions && (
        // min-w-0 + overflow-x-auto: at narrow desktop widths the actions scroll instead of clipping; p-1/-m-1 keeps focus rings visible.
        <div className="-m-1 ml-auto flex min-w-0 items-center gap-1.5 overflow-x-auto p-1 [&>*]:shrink-0">{actions}</div>
      )}
      {actionItems && actionItems.length > 0 && <PageHeaderActions items={actionItems} collapseBelow={actionsCollapseBelow} />}
    </header>
  );
}
