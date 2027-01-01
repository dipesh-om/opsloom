import type { DbRoleProblem, DbRoleStatus, PlatformMeDTO } from "@wb/types";
import type { StatusTone } from "@wb/ui/blocks/status-badge";

export type DbRoleAction = "check" | "resync" | "recreate";

export function canManageDbRoles(me: Pick<PlatformMeDTO, "permissions">): boolean {
  return me.permissions.includes("manage_db_roles");
}

export const DB_ROLE_FILTERS = ["all", "unhealthy", "healthy", "drifted", "missing_role", "error", "unknown"] as const;
export type DbRoleFilter = (typeof DB_ROLE_FILTERS)[number];

export const DB_ROLE_FILTER_LABEL: Record<DbRoleFilter, string> = {
  all: "All",
  unhealthy: "Unhealthy (drifted, missing or error)",
  healthy: "Healthy",
  drifted: "Drifted",
  missing_role: "Role missing",
  error: "Check failed",
  unknown: "Not checked yet",
};

export const DB_ROLE_STATUS_LABEL: Record<DbRoleStatus, string> = {
  healthy: "Healthy",
  drifted: "Drifted",
  missing_role: "Role missing",
  error: "Check failed",
  unknown: "Not checked",
};

/** The list filter to the `GET /v1/platform/db-roles` query ("all" sends nothing). */
export function dbRoleFilterToQuery(f: DbRoleFilter): { status?: Exclude<DbRoleFilter, "all"> } {
  return f === "all" ? {} : { status: f };
}

export function dbRoleTone(status: DbRoleStatus): StatusTone {
  if (status === "healthy") return "success";
  if (status === "drifted") return "warning";
  if (status === "missing_role" || status === "error") return "danger";
  return "neutral";
}

/** What a row offers. The server refuses a resync of a missing role (conflict), so that case offers recreate instead. */
export function dbRoleActions(status: DbRoleStatus): DbRoleAction[] {
  if (status === "missing_role") return ["check", "recreate"];
  if (status === "drifted" || status === "error") return ["check", "resync"];
  return ["check"];
}

const KIND_LABEL: Record<DbRoleProblem["kind"], string> = {
  role_missing: "Role missing",
  schema_owner: "Schema owner differs",
  table_not_granted: "Table not granted",
  stray_grant: "Stray grant",
  foreign_grant: "Grant on another workspace",
  default_privileges: "Default privileges differ",
};

export function problemText(p: DbRoleProblem): string {
  return `${KIND_LABEL[p.kind]}: ${p.object} (expected ${p.expected}, found ${p.actual})`;
}

export type CheckAllOutcome = { slug: string; status: DbRoleStatus } | { slug: string; error: string };

/** A 401 or 403 means the rest of a run would fail the same way (session gone, permission revoked): stop at once. */
export function isAuthStop(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
}

/** The result line of a bulk check: how many were checked, how many came back healthy, which calls failed, and how many never ran (`total` is the planned count). */
export function summarizeCheckAll(outcomes: readonly CheckAllOutcome[], total = outcomes.length) {
  let healthy = 0;
  let unhealthy = 0;
  const failed: { slug: string; error: string }[] = [];
  for (const o of outcomes) {
    if ("error" in o) failed.push(o);
    else if (o.status === "healthy") healthy++;
    else unhealthy++;
  }
  return { checked: healthy + unhealthy, healthy, unhealthy, failed, notRun: Math.max(0, total - outcomes.length) };
}
