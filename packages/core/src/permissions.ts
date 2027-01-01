// The v3 permission catalog (spec §4.2, 02-interfaces.md §5): the keys live in @wb/types; this file adds the
// labels, descriptions and groups the UI shows, and the checks over the caller's `MeDTO`.
import { PERMISSION_KEYS, type BaseRole, type MeDTO, type PermissionKey } from "@wb/types";

export { PERMISSION_KEYS, type PermissionKey, type BaseRole, type MeDTO };

export const PERMISSION_INFO: Record<PermissionKey, { label: string; description: string; group: string }> = {
  manage_workspace: { group: "Workspace", label: "Manage workspace", description: "Rename, slug, email domains, default roles, loop depth, quotas" },
  invite_members: { group: "Members", label: "Invite members", description: "Create, revoke and resend invitations; read invitations" },
  manage_members: { group: "Members", label: "Manage members", description: "Change roles and attributes, suspend, remove" },
  manage_roles: { group: "Access", label: "Manage roles", description: "Create, edit and delete custom roles; attribute definitions" },
  manage_access: { group: "Access", label: "Manage access", description: "Table, column, module and workflow access; state column locks; view as" },
  manage_modules: { group: "Build", label: "Manage modules", description: "Modules, table metadata, shared views" },
  manage_tables: { group: "Build", label: "Manage tables", description: "Table schema: create and alter tables, columns, types, constraints" },
  design_workflows: { group: "Build", label: "Design workflows", description: "Workflows, drafts, states, transitions, emitters, invokers, event types, webhook secrets" },
  publish_workflows: { group: "Build", label: "Publish workflows", description: "Publish workflow versions" },
  manage_forms: { group: "Build", label: "Manage forms", description: "Forms library and builder, publish" },
  manage_functions: { group: "Build", label: "Manage functions", description: "Functions editor, tests, publish" },
  manage_integrations: { group: "Build", label: "Manage integrations", description: "Connectors, operations, secrets, test console, every call" },
  manage_inflow: { group: "Inflow", label: "Manage inflow", description: "Inflow connections, secrets, syncs, Run now" },
  run_inflow_import: { group: "Inflow", label: "Run inflow imports", description: "Upload and import CSV files into existing syncs, and read their runs" },
  view_inflow_runs: { group: "Inflow", label: "View inflow runs", description: "Inflow run history and errors" },
  monitor_runs: { group: "Operations", label: "Monitor runs", description: "See every run, event and job; retry dead jobs; cancel runs" },
  view_audit: { group: "Operations", label: "View audit log", description: "Read the audit log" },
  export_data: { group: "Operations", label: "Export data", description: "Bulk exports across tables" },
  manage_rules: { group: "Build", label: "Manage rules", description: "Manage rules: create rules, edit drafts, run tries, tests and impact" },
  manage_reports: { group: "Build", label: "Manage reports", description: "Manage reports: create and edit definitions, build, refresh, schedule, grant access" },
  ledger_read: { group: "Ledger", label: "Read ledger", description: "Entries, lines, balances and buckets of the ledger" },
  ledger_read_owned: { group: "Ledger", label: "Read own-scope ledger", description: "Ledger accounts, balances, statements and entries only for accounts owned by rows the member can read; never widens ledger_read" },
  ledger_post: { group: "Ledger", label: "Post to ledger", description: "Programmatic and workflow postings, publish workflows that post, ledger catch-up" },
  ledger_request_manual: { group: "Ledger", label: "Request manual ledger entries", description: "Ask for a manual entry or a reversal (needs a second person to approve)" },
  ledger_approve_manual: { group: "Ledger", label: "Approve manual ledger entries", description: "Approve or reject another user's manual entry or reversal request" },
  ledger_manage_buckets: { group: "Ledger", label: "Manage ledger buckets", description: "Create, edit, archive buckets" },
  ledger_manage_settings: { group: "Ledger", label: "Manage ledger settings", description: "Settlement and outstanding buckets, cut-over, payment ledger mapping" },
  unmask_data: { group: "Operations", label: "Unmask data", description: "Reveal one masked cell at a time with a written reason (every reveal is audited)" },
  migration_overdue_manage: { group: "Operations", label: "Manage migration overdue runs", description: "See migrated runs held back because their timers were already due, and restart their timers" },
  publish_rules: { group: "Build", label: "Publish rules", description: "Publish rules: publish and retire rule versions" },
};

export function isOwnerOrAdmin(role: string | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

type PermissionHolder = Pick<MeDTO, "role" | "permissions"> | null | undefined;

/** Whether the caller holds `perm` (owner/admin hold every permission except `unmask_data`, which only a role can give, SP-CB-09). */
export function can(me: PermissionHolder, perm: PermissionKey): boolean {
  if (!me) return false;
  if (isOwnerOrAdmin(me.role) && perm !== "unmask_data") return true;
  return me.permissions.includes(perm);
}

/** Permissions whose screens the ops panel already has (CSV import from a table, export): holding only these keeps
 *  "Open builder" out of the ops sidebar, so the people who work records aren't sent to a builder they don't need. */
const OPS_SERVED_PERMISSIONS: readonly PermissionKey[] = ["run_inflow_import", "export_data"];

/** Whether the ops sidebar offers "Open builder": owner and admin, or a member holding a permission the builder alone serves.
 *  The builder app's own gate stays `canUseBuilder`: hiding the link takes nothing away from anyone who opens it. */
export function showsBuilderLink(me: PermissionHolder): boolean {
  if (!me) return false;
  if (isOwnerOrAdmin(me.role)) return true;
  return me.permissions.some((p) => !OPS_SERVED_PERMISSIONS.includes(p));
}

/** The builder app admits anyone holding at least one permission (spec §4.2). */
export function canUseBuilder(me: PermissionHolder): boolean {
  if (!me) return false;
  return isOwnerOrAdmin(me.role) || me.permissions.length > 0;
}
