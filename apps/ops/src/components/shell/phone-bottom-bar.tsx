"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ListTodoIcon, MenuIcon, SearchIcon } from "lucide-react";
import { useSidebar } from "@wb/ui/components/sidebar";
import { cn } from "@wb/ui/lib/utils";
import { useOps } from "@/components/ops-context";
import { CommandPalette } from "./command-palette";
import { phoneBadge } from "./task-counts";
import { useModules, useTaskCounts } from "./use-workspace-data";

const ITEM = "relative flex min-h-(--phone-bar-h) flex-1 flex-col items-center justify-center gap-0.5 text-xs font-medium text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring [&_svg]:size-5";

/** Phone-only bottom bar (below `md`): My tasks, Search and Menu (the sidebar drawer) are one tap away. */
export function PhoneBottomBar() {
  const { workspaceId, seg } = useOps();
  const pathname = usePathname();
  const { setOpenMobile } = useSidebar();
  const [searchOpen, setSearchOpen] = React.useState(false);
  const { data: modules = [] } = useModules(workspaceId);
  const { data: tasks } = useTaskCounts(workspaceId);
  const base = `/${seg}`;
  const tasksHref = `${base}/tasks`;
  const onTasks = pathname === tasksHref;
  const badge = phoneBadge(tasks?.total ?? 0, tasks?.floor ?? false);

  return (
    <nav aria-label="Quick navigation" data-phone-bottom-bar className="sticky bottom-0 z-30 flex shrink-0 border-t bg-background pb-[env(safe-area-inset-bottom)] md:hidden">
      <Link href={tasksHref} aria-current={onTasks ? "page" : undefined} className={cn(ITEM, onTasks && "text-foreground")}>
        <span className="relative">
          <ListTodoIcon aria-hidden />
          {badge && (
            <span aria-hidden className="absolute -right-4 -top-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold tabular-nums text-primary-foreground">
              {badge.text}
            </span>
          )}
        </span>
        My tasks
        {badge && <span className="sr-only">, {badge.words} waiting</span>}
      </Link>
      <button type="button" aria-haspopup="dialog" className={ITEM} onClick={() => setSearchOpen(true)}>
        <SearchIcon aria-hidden />
        Search
      </button>
      <button type="button" aria-haspopup="dialog" className={ITEM} onClick={() => setOpenMobile(true)}>
        <MenuIcon aria-hidden />
        Menu
      </button>
      <CommandPalette workspaceId={workspaceId} base={base} modules={modules} controlled={{ open: searchOpen, onOpenChange: setSearchOpen }} />
    </nav>
  );
}
