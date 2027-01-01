// Data side of the sidebar notifications item (pure, so it is testable without React): the list fetch and the unread count.
import { PlatformHttpError, type NotificationDTO, type Page } from "@wb/types";

/** The slice of the platform client the bell uses. */
export type NotificationsGetter = { get<T>(path: string, query?: Record<string, unknown>): Promise<T> };

/** The newest 50 notifications of a workspace. A 404 (collaboration endpoints not deployed yet) is an empty bell, not an error. */
export async function fetchNotifications(platform: NotificationsGetter, workspaceId: string): Promise<NotificationDTO[]> {
  try {
    return (await platform.get<Page<NotificationDTO>>(`/v1/workspaces/${workspaceId}/notifications`, { limit: 50 })).items;
  } catch (err) {
    if (err instanceof PlatformHttpError && err.status === 404) return [];
    throw err;
  }
}

export function unreadCount(items: readonly Pick<NotificationDTO, "readAt">[]): number {
  return items.filter((n) => !n.readAt).length;
}
