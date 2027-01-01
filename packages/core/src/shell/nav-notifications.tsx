"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellIcon, ShieldAlertIcon } from "lucide-react";
import { realtimeTopics, type MarkReadRequest } from "@wb/types";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Button } from "@wb/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "@wb/ui/components/sidebar";
import { cn } from "@wb/ui/lib/utils";
import { relativeTime } from "../format";
import { usePlatform } from "../platform/react";
import { useBroadcast } from "../query/broadcast";
import { tk } from "../table-grid/keys";
import { notificationHref } from "./notification-href";
import { fetchNotifications, unreadCount } from "./notifications-data";
import { bellCount, bellLabel } from "./unread-label";

export { notificationHref };

/** A leading icon per notification kind; only `platform_access` (a platform admin's break-glass grant or hidden-columns request) has one. */
export function notificationIcon(kind: string | undefined): React.ComponentType<{ className?: string }> | null {
  return kind === "platform_access" ? ShieldAlertIcon : null;
}

/**
 * Sidebar "Notifications" item: unread count on the button, a popover list, live through the private `user:<id>`
 * channel (`notification {id}` → refetch). Clicking an item marks it read and opens its link, mapped to the current app
 * (`notificationHref`). Kinds without an icon still render: title and body only.
 */
export function NavNotifications({ workspaceId, userId, app }: { workspaceId: string; userId: string; app: "builder" | "ops" }) {
  const platform = usePlatform();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { isMobile, setOpenMobile } = useSidebar();
  const [open, setOpen] = React.useState(false);

  const list = useQuery({
    queryKey: tk.notifications(workspaceId),
    queryFn: () => fetchNotifications(platform, workspaceId),
    retry: false,
  });
  const refetchList = React.useCallback(() => void queryClient.invalidateQueries({ queryKey: tk.notifications(workspaceId) }), [queryClient, workspaceId]);
  useBroadcast<{ id: string }>(realtimeTopics.user(userId), "notification", refetchList, refetchList);

  const markRead = useMutation({
    mutationFn: (body: MarkReadRequest) => platform.post("/v1/notifications/read", body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: tk.notifications(workspaceId) }),
  });

  const items = list.data ?? [];
  const unread = unreadCount(items);

  // Announce only increases (a new notification), not loads or mark-as-read.
  const [announcement, setAnnouncement] = React.useState("");
  const seen = React.useRef<number | null>(null);
  React.useEffect(() => {
    if (list.isPending) return;
    if (seen.current !== null && unread > seen.current) setAnnouncement(`${unread} unread notification${unread === 1 ? "" : "s"}`);
    seen.current = unread;
  }, [unread, list.isPending]);

  return (
    <SidebarMenuItem>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <SidebarMenuButton tooltip="Notifications" isActive={open} aria-label={bellLabel(unread)}>
            <span className="relative">
              <BellIcon />
              {unread > 0 && <span aria-hidden className="absolute -right-0.5 -top-0.5 hidden size-2 rounded-full bg-primary ring-2 ring-sidebar group-data-[collapsible=icon]:block" />}
            </span>
            <span>Notifications</span>
            {unread > 0 && (
              <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-foreground group-data-[collapsible=icon]:hidden">
                {bellCount(unread)}
              </span>
            )}
          </SidebarMenuButton>
        </PopoverTrigger>
        <PopoverContent side={isMobile ? "bottom" : "right"} align="start" aria-label="Notifications" className="w-80 p-0">
          <div className="flex h-10 items-center justify-between border-b px-3">
            <span className="text-sm font-semibold">Notifications</span>
            <Button variant="ghost" size="xs" disabled={unread === 0 || markRead.isPending} onClick={() => markRead.mutate({ all: true })}>
              Mark all read
            </Button>
          </div>
          <div className="max-h-96 overflow-y-auto">
            {list.isPending ? (
              <p className="p-4 text-center text-sm text-muted-foreground">Loading…</p>
            ) : list.isError ? (
              <ErrorState variant="inline" title="Couldn't load notifications" onRetry={() => void list.refetch()} retrying={list.isFetching} />
            ) : items.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted-foreground">You&apos;re all caught up</p>
            ) : (
              <ul className="py-1">
                {items.map((n) => (
                  <li key={n.id}>
                    <button
                      type="button"
                      className="flex w-full gap-2.5 px-3 py-2 text-left hover:bg-accent"
                      onClick={() => {
                        setOpen(false);
                        if (isMobile) setOpenMobile(false);
                        if (!n.readAt) markRead.mutate({ ids: [n.id] });
                        const href = notificationHref(n.link, app);
                        if (!href) return;
                        if (/^https?:\/\//.test(href)) window.location.assign(href);
                        else router.push(href);
                      }}
                    >
                      <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", n.readAt ? "bg-transparent" : "bg-primary")} aria-hidden />
                      {!n.readAt && <span className="sr-only">Unread: </span>}
                      {(() => {
                        const Icon = notificationIcon(n.kind);
                        return Icon ? <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" /> : null;
                      })()}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{n.title}</span>
                        {n.body && <span className="block truncate text-xs text-muted-foreground">{n.body}</span>}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(n.createdAt)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </PopoverContent>
      </Popover>
      <span role="status" aria-live="polite" className="sr-only">{announcement}</span>
    </SidebarMenuItem>
  );
}
