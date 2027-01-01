/** Accessible name of the bell: the count is part of it so a screen reader hears it with the button. */
export function bellLabel(unread: number): string {
  return unread > 0 ? `Notifications, ${unread} unread` : "Notifications";
}

/** The count shown on the badge; capped so it fits a 20px pill. */
export function bellCount(unread: number): string {
  return unread > 99 ? "99+" : String(unread);
}
