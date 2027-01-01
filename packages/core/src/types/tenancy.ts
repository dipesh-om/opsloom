// Shapes of the tenancy RPCs from spec §3 (T1). The RPC results are jsonb, so callers cast to these.

export type InvitationState = "pending" | "expired" | "accepted" | "revoked";

/** `get_invitation(p_token)` — safe to show to anyone holding the link. */
export type InvitationInfo = {
  workspace_name: string;
  workspace_slug?: string | null;
  inviter_name: string | null;
  email: string;
  role: "admin" | "member";
  role_keys?: string[];
  role_names?: string[];
  state: InvitationState;
  expires_at?: string | null;
};

/** `accept_invitation(p_token)` — at least the workspace to open next. */
export type AcceptInvitationResult = {
  workspace_id: string;
  workspace_slug?: string | null;
  role?: string;
};

/** `list_joinable_workspaces()` rows. */
export type JoinableWorkspace = {
  id: string;
  name: string;
  slug?: string | null;
  member_count?: number;
};

/** A workspace row plus the caller's membership, as the pickers and switchers use it. */
export type WorkspaceSummary = {
  id: string;
  name: string;
  slug: string | null;
  role: string;
};

/** Path segment for a workspace in URLs (slug when there is one). */
export function workspaceSegment(ws: { id: string; slug?: string | null }): string {
  return ws.slug || ws.id;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
