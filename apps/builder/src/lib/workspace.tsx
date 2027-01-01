"use client";

// Client-side workspace context for every page under /w/[ws]. The layout (a server component) resolves the
// workspace + the caller's MeDTO (`GET /v1/workspaces/:ws/me`) once and hands them down; `useMe()` in
// `./platform` reads it. The values come from the layout (`GET /v1/workspaces`, `/me`).
import * as React from "react";
import { can as canPerm, isOwnerOrAdmin, type MeDTO, type PermissionKey } from "@wb/core/permissions";
import { configIsLocked } from "@wb/core/shell/config-lock-banner";
import { workspaceSegment, type WorkspaceSummary } from "@wb/core/types/tenancy";

export type BuilderUser = { id: string; email: string | null; full_name: string | null; avatar_url: string | null };
export type BuilderWorkspace = { id: string; name: string; slug: string | null; role: string };

type Ctx = {
  workspace: BuilderWorkspace;
  /** Workspace id (all query keys use it). */
  wsId: string;
  /** Path prefix for links: `/w/<slug>`. */
  base: string;
  user: BuilderUser;
  /** The caller's MeDTO (`GET /v1/workspaces/:ws/me`); same value as `me`. */
  permissions: MeDTO;
  /** The caller's MeDTO (`GET /v1/workspaces/:ws/me`). */
  me: MeDTO;
  can: (p: PermissionKey) => boolean;
  /** Configuration is locked now (config as code): `canEdit` is false for everything but a read. Follows the unlock window's end without a reload. */
  locked: boolean;
  /** `can(p)` and the workspace's configuration is editable now: use it on the controls that save configuration (not on whether a page is visible). */
  canEdit: (p: PermissionKey) => boolean;
  isAdmin: boolean;
  isOwner: boolean;
};

const WorkspaceContext = React.createContext<Ctx | null>(null);

/** The caller's workspaces (switcher + current name), as the layout loaded them. */
export function useMyWorkspaces(_userId: string, initial: WorkspaceSummary[]) {
  return initial;
}

/** `current` with its name/slug taken from the live workspaces list. */
export function useLiveWorkspace<W extends WorkspaceSummary>(userId: string, current: W, initial: WorkspaceSummary[]): W {
  const live = useMyWorkspaces(userId, initial).find((w) => w.id === current.id);
  const name = live?.name ?? current.name;
  const slug = live ? live.slug : current.slug;
  return React.useMemo(
    () => (name === current.name && slug === current.slug ? current : { ...current, name, slug }),
    [current, name, slug],
  );
}

export function WorkspaceProvider({
  workspace: initialWorkspace,
  workspaces,
  user,
  permissions: initial,
  children,
}: {
  workspace: BuilderWorkspace;
  workspaces: WorkspaceSummary[];
  user: BuilderUser;
  permissions: MeDTO;
  children: React.ReactNode;
}) {
  const workspace = useLiveWorkspace(user.id, initialWorkspace, workspaces);
  const permissions = initial;
  // the unlock window ends by itself: a clock turns the controls off then
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!permissions.configLock) return;
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [permissions.configLock]);
  const locked = configIsLocked(permissions.configLock, now);
  const value = React.useMemo<Ctx>(
    () => ({
      workspace,
      wsId: workspace.id,
      base: `/w/${workspaceSegment(workspace)}`,
      user,
      permissions,
      me: permissions,
      can: (p) => canPerm(permissions, p),
      locked,
      canEdit: (p) => !locked && canPerm(permissions, p),
      isAdmin: isOwnerOrAdmin(permissions.role),
      isOwner: permissions.role === "owner",
    }),
    [workspace, user, permissions, locked],
  );
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace() {
  const ctx = React.useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace outside /w/[ws]");
  return ctx;
}
