import type { PlatformMeDTO } from "@wb/types";

export type AdminNavKey = "overview" | "workspaces" | "jobs" | "system" | "access-grants" | "members" | "audit" | "db-roles" | "limits";

export type AdminNavItem = {
  key: AdminNavKey;
  title: string;
  href: string;
  /** Active only on an exact path match (the overview lives at "/"). */
  exact?: boolean;
  /** Extra path prefixes that also mark the item active (jobs includes the dead letters). */
  activePrefixes?: string[];
};

// D8: every platform role sees every screen. What differs per role is the actions on a screen
// (`workspaceActions`, Task 13, and the db-roles actions); the server re-checks each one.
const SCREENS: readonly AdminNavItem[] = [
  { key: "overview", title: "Overview", href: "/", exact: true },
  { key: "workspaces", title: "Workspaces", href: "/workspaces" },
  { key: "jobs", title: "Jobs", href: "/jobs" },
  { key: "system", title: "System", href: "/system" },
  { key: "db-roles", title: "Database roles", href: "/db-roles" },
  { key: "limits", title: "Limits", href: "/limits" },
  { key: "access-grants", title: "Access grants", href: "/access-grants" },
  { key: "members", title: "Members", href: "/members" },
  { key: "audit", title: "Audit log", href: "/audit" },
];

/** The sidebar items for the signed-in platform member. No role (or no `view_platform`) → none; the app shows /no-access. */
export function adminNav(me: PlatformMeDTO): AdminNavItem[] {
  if (me.role === null || !me.permissions.includes("view_platform")) return [];
  return SCREENS.map((i) => ({ ...i }));
}
