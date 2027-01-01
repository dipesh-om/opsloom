import { ArrowUpRightIcon, LockIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { canUseBuilder } from "@wb/core/permissions";
import { isBusyError } from "@wb/core/server/busy";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { readSidebarOpen } from "@wb/core/server/sidebar";
import { AppShell } from "@wb/core/shell/app-shell";
import { BreakGlassBanner } from "@wb/core/shell/break-glass-banner";
import { ConfigLockBanner } from "@wb/core/shell/config-lock-banner";
import { SuspendedGate } from "@wb/core/shell/workspace-suspended";
import { PickerLayout } from "@wb/core/shell/picker";
import { WorkspaceBusyPage } from "@wb/core/shell/workspace-busy";
import { opsUrl } from "@wb/core/urls";
import { workspaceSegment } from "@wb/core/types/tenancy";
import { BuilderSidebar } from "@/components/shell/builder-sidebar";
import { WorkspaceProvider } from "@/lib/workspace";

// Server-side: auth gate, workspace + permission lookup, and the sidebar's initial open state (cookie), so
// the shell renders at its final width on the first paint. The layout persists across navigations.
export default async function BuilderWorkspaceLayout({ children, params }: LayoutProps<"/w/[ws]">) {
  const { ws } = await params;
  // The platform's request budget for this workspace is used up (it already retried once): say so, not "Something went wrong".
  const ctx = await loadWorkspaceContext(ws, "builder").catch((e: unknown) => {
    if (isBusyError(e)) return null;
    throw e;
  });
  if (!ctx) return <WorkspaceBusyPage />;

  if (!canUseBuilder(ctx.permissions)) {
    return (
      <PickerLayout appName="Opsloom" user={ctx.user}>
        <div className="rounded-lg border bg-background">
          <EmptyState
            icon={<LockIcon />}
            title={`You can't build in ${ctx.workspace.name}`}
            description="The builder needs a permission such as Build workflows or Manage members. Ask a workspace admin, or work records in the ops panel."
            action={
              <Button asChild size="sm">
                <a href={opsUrl(`/${workspaceSegment(ctx.workspace)}`)}>
                  Open ops panel <ArrowUpRightIcon />
                </a>
              </Button>
            }
          />
        </div>
      </PickerLayout>
    );
  }

  return (
    <AppShell
      defaultOpen={await readSidebarOpen()}
      banner={
        <>
          <BreakGlassBanner me={ctx.permissions} />
          <ConfigLockBanner me={ctx.permissions} />
        </>
      }
      sidebar={
        <BuilderSidebar
          workspace={ctx.workspace}
          workspaces={ctx.workspaces}
          user={ctx.user}
          permissions={ctx.permissions}
        />
      }
    >
      <WorkspaceProvider workspace={ctx.workspace} workspaces={ctx.workspaces} user={ctx.user} permissions={ctx.permissions}>
        <SuspendedGate status={ctx.permissions.breakGlass ? undefined : ctx.permissions.workspaceStatus} allow={["/settings/platform-access"]}>
          {children}
        </SuspendedGate>
      </WorkspaceProvider>
    </AppShell>
  );
}
