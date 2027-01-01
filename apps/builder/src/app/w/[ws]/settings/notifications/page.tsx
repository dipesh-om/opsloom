import type { Metadata } from "next";
import { NotificationsPage } from "@/components/settings/notifications-page";

export const metadata: Metadata = { title: "Notifications" };

// The page gates itself on manage_integrations (a NoAccess state); the server checks every request regardless.
export default function NotificationsPageRoute() {
  return <NotificationsPage />;
}
