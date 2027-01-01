import type { Metadata } from "next";
import { LockIcon } from "lucide-react";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { CreateWorkspaceForm } from "@/components/create-workspace-form";
import { canCreateWorkspace } from "@/lib/create-workspace";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "New workspace" };

export default async function Page() {
  const me = await requirePlatform();
  const crumbs = [{ label: "Workspaces", href: "/workspaces" }, { label: "New workspace" }];
  // Fails closed: without the permission or a second factor the form is not rendered at all (the server checks again).
  if (!canCreateWorkspace(me)) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <EmptyState
          icon={<LockIcon />}
          title="You can't create workspaces"
          description={
            me.permissions.includes("manage_platform_workspaces")
              ? "Creating a workspace needs a second factor. Sign in again with MFA."
              : "Creating a workspace needs the manage platform workspaces permission."
          }
        />
      </>
    );
  }
  return (
    <>
      <PageHeader crumbs={crumbs} />
      <CreateWorkspaceForm />
    </>
  );
}
