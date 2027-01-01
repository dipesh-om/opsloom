import type { PlatformMeDTO, PlatformPermissionKey, WorkspaceStatus } from "@wb/types";

export type WorkspaceAction = "suspend" | "resume" | "quotas" | "break_glass" | "delete" | "restore";

/**
 * Which actions the console offers on a workspace (D8). Pure: driven by the permission keys of
 * `GET /v1/platform/me` and the workspace status. This only decides visibility; the server re-checks every action.
 *
 * - active: suspend, quotas, break-glass (delete needs a suspended workspace first)
 * - suspended: resume, quotas, break-glass, delete
 * - deleting: restore only (until the purge starts)
 */
export function workspaceActions(me: Pick<PlatformMeDTO, "permissions">, ws: { status: WorkspaceStatus }): WorkspaceAction[] {
  const has = (k: PlatformPermissionKey) => me.permissions.includes(k);
  const out: WorkspaceAction[] = [];
  if (ws.status === "deleting") {
    if (has("delete_workspaces")) out.push("restore");
    return out;
  }
  if (has("manage_platform_workspaces")) out.push(ws.status === "active" ? "suspend" : "resume", "quotas");
  if (has("request_break_glass")) out.push("break_glass");
  if (ws.status === "suspended" && has("delete_workspaces")) out.push("delete");
  return out;
}
