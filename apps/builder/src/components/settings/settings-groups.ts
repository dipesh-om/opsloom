// The settings pages as the side menu groups them (BLD-D2). Pure: imported by the menu and `node --test`.
import type { SettingsPage } from "@/lib/nav";

const GROUPS: readonly { label: string; pages: readonly SettingsPage[] }[] = [
  { label: "Workspace", pages: ["workspace", "branding", "notifications", "email"] },
  { label: "People", pages: ["members", "invitations", "roles", "attributes"] },
  { label: "Access and security", pages: ["access", "platform-access", "api-keys", "audit"] },
];

/** The groups in the menu's order, each with only the pages the person may open; a group with none is dropped. */
export function settingsGroups(allowed: readonly SettingsPage[]): { label: string; pages: SettingsPage[] }[] {
  const ok = new Set(allowed);
  return GROUPS.map((g) => ({ label: g.label, pages: g.pages.filter((p) => ok.has(p)) })).filter((g) => g.pages.length > 0);
}
