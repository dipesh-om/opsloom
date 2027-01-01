import type { Metadata } from "next";
import { ArrowUpRightIcon, BlocksIcon } from "lucide-react";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { listMyWorkspaces, requireUser } from "@wb/core/server/workspace";
import { PickerLayout, WorkspaceList } from "@wb/core/shell/picker";
import { opsUrl } from "@wb/core/urls";
import { workspaceSegment } from "@wb/core/types/tenancy";

export const metadata: Metadata = { title: "Workspaces" };

export default async function WorkspacePicker() {
  const { user } = await requireUser();
  const workspaces = await listMyWorkspaces("builder");

  return (
    <PickerLayout appName="Opsloom" user={user}>
      <div className="mb-4 flex items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Workspaces</h1>
          <p className="text-sm text-muted-foreground">Pick a workspace to build in.</p>
        </div>
      </div>
      <WorkspaceList
        items={workspaces.map((ws) => ({
          workspace: ws,
          href: `/w/${workspaceSegment(ws)}`,
          extra: (
            <a
              href={opsUrl(`/${workspaceSegment(ws)}`)}
              className="hidden items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground sm:inline-flex"
            >
              Ops <ArrowUpRightIcon className="size-3" />
            </a>
          ),
        }))}
        empty={
          <EmptyState
            icon={<BlocksIcon />}
            title="No workspaces yet"
            description="Ask a workspace admin for an invite link."
          />
        }
      />
    </PickerLayout>
  );
}
