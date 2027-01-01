import type { Metadata } from "next";
import { NotificationPreferencesPage } from "@/components/notifications/notification-preferences-page";

export const metadata: Metadata = { title: "Notification preferences" };

export default function Page() {
  return <NotificationPreferencesPage />;
}
