import type { ModuleDTO, WorkspaceDTO } from "@wb/types";
import { showsBuilderLink } from "@wb/core/permissions";
import { platformServer } from "@wb/core/platform/server";
import { isBusyError } from "@wb/core/server/busy";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { readSidebarOpen } from "@wb/core/server/sidebar";
import { AppShell } from "@wb/core/shell/app-shell";
import { BreakGlassBanner } from "@wb/core/shell/break-glass-banner";
import { ConfigLockBanner } from "@wb/core/shell/config-lock-banner";
import { SuspendedGate } from "@wb/core/shell/workspace-suspended";
import { WorkspaceBusyPage } from "@wb/core/shell/workspace-busy";
import { workspaceSegment } from "@wb/core/types/tenancy";
import { OpsSidebar } from "@/components/shell/ops-sidebar";
import { PhoneBottomBar } from "@/components/shell/phone-bottom-bar";
import { themeCss, themeOf } from "@/lib/workspace-theme";
import { OpsContextProvider } from "@/components/ops-context";
import { PendingPhotosGuard } from "@/components/record/photo-checklist/pending-guard";

// Server-side: auth gate, workspace/membership lookup, the sidebar's initial open state from the cookie and the first
// paint of the module → table nav (`GET /v1/workspaces/:ws/modules`, already filtered by `t:view`). The client keeps
// it fresh through TanStack Query (`tk.modules`). This layout persists across navigations, so the sidebar is never
// remounted; pages update through TanStack Query, never router.refresh().
export default async function OpsWorkspaceLayout({ children, params }: LayoutProps<"/[ws]">) {
  const { ws } = await params;
  // The platform's request budget for this workspace is used up (it already retried once): say so, not "Something went wrong".
  const ctx = await loadWorkspaceContext(ws, "ops").catch((e: unknown) => {
    if (isBusyError(e)) return null;
    throw e;
  });
  if (!ctx) return <WorkspaceBusyPage />;
  const defaultOpen = await readSidebarOpen();
  // A failure here must not take the whole workspace down: the sidebar then loads its modules on the client.
  const initialModules = await (await platformServer({ client: "ops" }))
    .get<ModuleDTO[]>(`/v1/workspaces/${ctx.workspace.id}/modules`)
    .catch(() => undefined);

  // UX-T1: the workspace theme (`settings.branding`). Any failure just keeps the default look.
  const css = themeCss(
    themeOf(
      await (await platformServer({ client: "ops" }))
        .get<WorkspaceDTO>(`/v1/workspaces/${ctx.workspace.id}`)
        .then((w) => w.settings)
        .catch(() => undefined),
    ),
  );

  return (
    <OpsContextProvider
      value={{
        workspaceId: ctx.workspace.id,
        seg: workspaceSegment(ctx.workspace),
        workspaceName: ctx.workspace.name,
        userId: ctx.user.id,
        userName: ctx.user.full_name || ctx.user.email || "Me",
        role: ctx.permissions.role,
        roles: ctx.permissions.roles,
        permissions: ctx.permissions.permissions,
      }}
    >
      {css ? <style data-testid="workspace-theme">{css}</style> : null}
      <AppShell
        defaultOpen={defaultOpen}
        banner={
          <>
            <BreakGlassBanner me={ctx.permissions} />
            <ConfigLockBanner me={ctx.permissions} />
          </>
        }
        sidebar={
          <OpsSidebar
            workspace={ctx.workspace}
            workspaces={ctx.workspaces}
            user={ctx.user}
            initialModules={initialModules}
            canBuild={showsBuilderLink(ctx.permissions)}
          />
        }
      >
        <SuspendedGate status={ctx.permissions.breakGlass ? undefined : ctx.permissions.workspaceStatus}>{children}</SuspendedGate>
        <PhoneBottomBar />
        <PendingPhotosGuard userId={ctx.user.id} />
      </AppShell>
    </OpsContextProvider>
  );
}
