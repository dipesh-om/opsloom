import "server-only";
import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import type { MeDTO, WorkspaceSummaryDTO } from "@wb/types";
import { getUser } from "../auth/server";
import { platformServer, PlatformHttpError, type PlatformClientKind } from "../platform/server";
import { signedInTarget } from "../urls";
import { withBusyRetry } from "./busy";

// Workspace reads for the shells, over the platform API (02-interfaces.md §3 WorkspaceModule, the W0 reads).
// Each read takes the calling app so its requests carry `x-wb-client` (decision A-10).

export type SessionUser = {
  id: string;
  email: string | null;
  full_name: string | null;
  avatar_url: string | null;
};

export type WorkspaceContext = {
  user: SessionUser;
  workspace: WorkspaceSummaryDTO;
  /** The caller's membership (`GET /v1/workspaces/:ws/me`): base role, role keys, permission keys, attributes. */
  permissions: MeDTO;
  /** Every workspace the user belongs to (for the switcher). */
  workspaces: WorkspaceSummaryDTO[];
};

/** The signed-in user (verified by the platform with the session cookie); redirects to /login without a session. */
export const requireUser = cache(async (): Promise<{ user: SessionUser }> => {
  const user = await getUser();
  if (!user) redirect("/login");
  return { user: { id: user.id, email: user.email, full_name: user.name, avatar_url: user.image } };
});

/**
 * For /login: when already signed in, go straight to `next` (a path, or an absolute URL on either app's
 * origin) or "/".
 */
export async function redirectIfSignedIn(next: string | null | undefined) {
  // getUser asks the platform (not just the cookie): a revoked or expired session still has a cookie, and
  // requireUser() would bounce it straight back here (a /login ↔ / redirect loop).
  const user = await getUser();
  if (!user) return;
  redirect(signedInTarget(next) ?? "/");
}

const platform = cache((client?: PlatformClientKind) => platformServer({ client }));

/** Maps the platform's auth and tenancy errors onto Next navigation: 401 → /login, 404 → the not-found page. A 429 is retried once first (a second one is for the layout to show as "busy"). */
async function call<T>(fn: () => Promise<T>, ws?: string): Promise<T> {
  try {
    return await withBusyRetry(fn);
  } catch (e) {
    if (e instanceof PlatformHttpError) {
      // The Auth server accepted the session (requireUser) but the platform did not: send `error` so /login shows
      // the form instead of bouncing a signed-in user back here (a /login ↔ / redirect loop).
      if (e.status === 401) redirect(`/login?error=${encodeURIComponent("Your session could not be verified. Sign in again.")}`);
      if (e.status === 404) notFound();
      // (Track X) the break-glass grant ended or was revoked while the tab was open: a route handler deletes the wb_bg_ cookies
      // (a Server Component cannot) and lands on the picker
      if (e.status === 403 && e.code === "break_glass_expired") redirect(`/auth/break-glass-ended?ws=${encodeURIComponent(ws ?? "")}`);
    }
    throw e;
  }
}

/** Workspaces the user belongs to (`GET /v1/workspaces`). */
export const listMyWorkspaces = cache(async (client?: PlatformClientKind): Promise<WorkspaceSummaryDTO[]> => {
  await requireUser();
  const p = await platform(client);
  return call(() => p.get<WorkspaceSummaryDTO[]>("/v1/workspaces"));
});

/** The caller's membership in workspace `ws` (id or slug): `GET /v1/workspaces/:ws/me`. Not a member → 404 page. */
export const getMe = cache(async (ws: string, client?: PlatformClientKind): Promise<MeDTO> => {
  await requireUser();
  const p = await platform(client);
  return call(() => p.get<MeDTO>(`/v1/workspaces/${encodeURIComponent(ws)}/me`), ws);
});

/**
 * Resolves the `[ws]` URL segment (slug or id) through `/me`, plus the switcher's workspace list. A workspace the
 * caller is not a member of renders the 404 page (the platform never says whether it exists).
 */
export const loadWorkspaceContext = cache(async (segment: string, client?: PlatformClientKind): Promise<WorkspaceContext> => {
  const { user } = await requireUser();
  const ws = decodeURIComponent(segment);
  const [me, workspaces] = await Promise.all([getMe(ws, client), listMyWorkspaces(client)]);
  let workspace = workspaces.find((w) => w.id === me.workspaceId);
  // (Track X) a break-glass reader is no member, so the workspace is not in their list: describe it from the URL segment
  if (!workspace && me.breakGlass) {
    workspace = { id: me.workspaceId, name: ws, slug: ws, role: "member" };
    return { user, workspace, permissions: me, workspaces: [workspace, ...workspaces] };
  }
  if (!workspace) notFound();
  return { user, workspace, permissions: me, workspaces };
});
