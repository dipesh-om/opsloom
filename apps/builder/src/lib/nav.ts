// The builder's section navigation, gated by the caller's MeDTO (spec §5.2: the builder admits anyone with one
// permission or a per-workflow design right; each page gates on its specific permission). Pure: imported by the
// sidebar and `node --test`. The server always re-checks; this only hides what can't be used.
import { can, isOwnerOrAdmin, type MeDTO, type PermissionKey } from "@wb/core/permissions";
import type { TableTab } from "./table-tabs";

export type NavKey =
  | "home"
  | "modules"
  | "workflows"
  | "forms"
  | "functions"
  | "rules"
  | "reports"
  | "integrations"
  | "connections"
  | "runs"
  | "events"
  | "settings";

/** The sidebar headings, in order (Home and Settings stand alone, unlabelled): Build the models, Connect the outside, Operate what runs. */
export const NAV_GROUPS: readonly { id: string; label?: string; keys: readonly NavKey[] }[] = [
  { id: "home", keys: ["home"] },
  { id: "build", label: "Build", keys: ["modules", "workflows", "forms", "functions", "rules", "reports"] },
  { id: "connect", label: "Connect", keys: ["integrations", "connections"] },
  { id: "operate", label: "Operate", keys: ["runs", "events"] },
  { id: "settings", keys: ["settings"] },
];

export type NavItem = { key: NavKey; href: string; label: string };

type Holder = Pick<MeDTO, "role" | "permissions">;

/** Sections in display order; `gate` = any of these permissions (null = every member). */
const SECTIONS: readonly { key: NavKey; label: string; gate: readonly PermissionKey[] | null }[] = [
  { key: "home", label: "Home", gate: null },
  { key: "modules", label: "Modules", gate: ["manage_modules", "manage_tables", "manage_access"] },
  { key: "workflows", label: "Workflows", gate: null },
  { key: "forms", label: "Forms", gate: ["manage_forms"] },
  { key: "functions", label: "Functions", gate: ["manage_functions"] },
  { key: "rules", label: "Rules", gate: ["manage_rules", "publish_rules"] },
  { key: "reports", label: "Reports", gate: ["manage_reports"] },
  { key: "integrations", label: "API connectors", gate: ["manage_integrations"] },
  { key: "connections", label: "Data sources", gate: ["manage_inflow", "view_inflow_runs", "run_inflow_import"] },
  { key: "runs", label: "Runs", gate: null },
  { key: "events", label: "Events", gate: ["monitor_runs"] },
  { key: "settings", label: "Settings", gate: ["manage_workspace", "invite_members", "manage_members", "manage_roles", "manage_access", "view_audit", "manage_integrations"] },
];

export type SettingsPage = "workspace" | "branding" | "members" | "invitations" | "roles" | "attributes" | "access" | "audit" | "platform-access" | "api-keys" | "notifications" | "email";

/** The settings pages (02-interfaces §11.1) in order, each with its gate (any of). */
/** `gate` = any of these permissions, or "admin" (workspace owner or admin only: not a permission, custom roles cannot hold it). */
const SETTINGS: readonly { page: SettingsPage; gate: readonly PermissionKey[] | "admin" }[] = [
  { page: "workspace", gate: ["manage_workspace"] },
  // (UX-T1) the ops theme: colours and font; written to settings.branding by PATCH workspace, so `manage_workspace`
  { page: "branding", gate: ["manage_workspace"] },
  { page: "members", gate: ["manage_members", "invite_members"] },
  { page: "invitations", gate: ["invite_members"] },
  { page: "roles", gate: ["manage_roles"] },
  { page: "attributes", gate: ["manage_roles"] },
  // (SP1-08) role x object matrix of the grants; each cell links to the object's own access screen
  { page: "access", gate: ["manage_access"] },
  { page: "audit", gate: ["view_audit"] },
  // (Track X) platform admins' break-glass grants on this workspace; inside Settings, so the top-level link count is unchanged
  { page: "platform-access", gate: ["view_audit"] },
  // (CE-I5) per-client API keys: the server admits the workspace owner and admins only
  { page: "api-keys", gate: "admin" },
  // (SP1-06) templates, delivery log and per-role defaults of the notification centre: `manage_integrations`, as on the server
  { page: "notifications", gate: ["manage_integrations"] },
  // (A7) the workspace's own outgoing mail server: `manage_integrations`, as on the server
  { page: "email", gate: ["manage_integrations"] },
];

const anyOf = (me: Holder, gate: readonly PermissionKey[] | null) => gate === null || gate.some((p) => can(me, p));

/** Whether the caller can open the section `key`. */
export function canOpen(me: Holder, key: NavKey): boolean {
  const section = SECTIONS.find((s) => s.key === key);
  return !!section && anyOf(me, section.gate);
}

/**
 * How the caller may open a table page on `tab`: `"full"` behind the modules gate, `"inflow"` (the Inflow tab alone, read-only
 * unless they also manage inflow) with only an inflow permission, or `null`. Table data stays behind the table's own `view`, server-side.
 */
export function tableAccess(me: Holder, tab: TableTab): "full" | "inflow" | null {
  if (canOpen(me, "modules")) return "full";
  return tab === "inflow" && canOpen(me, "connections") ? "inflow" : null;
}

/** A section's label and the permissions that open it (any of; empty = every member), for the no-access page. */
export function sectionAccess(key: NavKey): { label: string; permissions: readonly PermissionKey[] } {
  const section = SECTIONS.find((s) => s.key === key)!;
  return { label: section.label, permissions: section.gate ?? [] };
}

/** The settings pages the caller can open, in order. */
export function settingsPages(me: Holder): SettingsPage[] {
  return SETTINGS.filter((s) => (s.gate === "admin" ? isOwnerOrAdmin(me.role) : anyOf(me, s.gate))).map((s) => s.page);
}

/**
 * The caller's sections, in order. `base` is the workspace path prefix (`/w/<slug>`); hrefs are `${base}/<section>`,
 * and Settings links to the first settings page the caller can open.
 */
export function builderNav(me: MeDTO, base = ""): NavItem[] {
  return SECTIONS.filter((s) => anyOf(me, s.gate)).map(({ key, label }) => ({
    key,
    label,
    href: key === "settings" ? `${base}/settings/${settingsPages(me)[0]}` : key === "home" ? base : `${base}/${key}`,
  }));
}
