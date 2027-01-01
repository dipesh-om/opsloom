import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { InboxIcon } from "lucide-react";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { listMyWorkspaces, requireUser } from "@wb/core/server/workspace";
import { PickerLayout, WorkspaceList } from "@wb/core/shell/picker";
import { workspaceSegment } from "@wb/core/types/tenancy";

export const metadata: Metadata = { title: "Workspaces" };

export default async function WorkspacePicker({ searchParams }: { searchParams: Promise<{ ended?: string }> }) {
  const { ended } = await searchParams;
  const { user } = await requireUser();
  const workspaces = await listMyWorkspaces("ops");
  // Nothing to choose: go straight in (not right after a break-glass grant ended: no redirect loop).
  if (workspaces.length === 1 && !ended) redirect(`/${workspaceSegment(workspaces[0])}`);

  return (
    <PickerLayout appName="Opsloom" user={user}>
      <div className="mb-4">
        <h1 className="text-lg font-semibold">Workspaces</h1>
        <p className="text-sm text-muted-foreground">Pick a workspace to work in.</p>
      </div>
      <WorkspaceList
        items={workspaces.map((ws) => ({ workspace: ws, href: `/${workspaceSegment(ws)}` }))}
        empty={
          <EmptyState
            icon={<InboxIcon />}
            title="You're not in a workspace yet"
            description="Ask a workspace admin for an invite link."
          />
        }
      />
    </PickerLayout>
  );
}
