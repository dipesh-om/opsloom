import type { Metadata } from "next";
import { EmailSettingsPage } from "@/components/settings/email-settings-page";

export const metadata: Metadata = { title: "Email settings" };

// The page gates itself on manage_integrations (a NoAccess state); the server checks every request regardless.
export default function EmailSettingsRoute() {
  return <EmailSettingsPage />;
}
