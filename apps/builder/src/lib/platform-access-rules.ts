// Settings > Platform access: who may do what with a platform admin's break-glass grant (02-interfaces.md §12.4,
// Decision Q12 (c)). Pure: imported by the page and `node --test`. The server re-checks every one of these, so this only
// decides which buttons to show.
import { can, type MeDTO } from "@wb/core/permissions";
import type { AccessGrantDTO } from "@wb/types";

export type HiddenColumnAction = "approve" | "refuse" | "withdraw";

type Holder = Pick<MeDTO, "role" | "permissions">;

const isLive = (g: Pick<AccessGrantDTO, "state">) => g.state === "active";

/**
 * The hidden-column decisions the caller may take on `grant`: the workspace **owner** only (the base role; not
 * `manage_workspace`, not admins, however many permissions they hold). A pending request can be approved or refused,
 * an approval withdrawn; a refusal or withdrawal is final for that grant, and an ended grant has nothing to decide.
 */
export function hiddenColumnActions(me: Holder & Pick<MeDTO, "userId">, grant: Pick<AccessGrantDTO, "state" | "includeHidden" | "userId">): HiddenColumnAction[] {
  if (me.role !== "owner" || !isLive(grant) || grant.userId === me.userId) return []; // the holder never decides on their own grant
  if (grant.includeHidden === "pending") return ["approve", "refuse"];
  if (grant.includeHidden === "approved") return ["withdraw"];
  return [];
}

/** Revoking a live grant: the owner or a `manage_workspace` holder. */
export function canRevokeGrant(me: Holder, grant: Pick<AccessGrantDTO, "state">): boolean {
  return isLive(grant) && (me.role === "owner" || can(me, "manage_workspace"));
}

/** Pending hidden-column requests of live grants pinned at the top, then live grants, then ended ones; newest first within each group. */
export function orderGrants<G extends Pick<AccessGrantDTO, "state" | "includeHidden" | "createdAt">>(grants: readonly G[]): G[] {
  const rank = (g: G) => (isLive(g) ? (g.includeHidden === "pending" ? 0 : 1) : 2);
  return [...grants].sort((a, b) => rank(a) - rank(b) || (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}
