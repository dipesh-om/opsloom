"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import type { PlatformMeDTO, PlatformWorkspaceDetailDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import { opsUrl } from "@wb/core/urls";
import { workspaceActions, type WorkspaceAction } from "@/lib/actions";
import { BreakGlassDialog } from "./break-glass-dialog";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";

/**
 * The action buttons of a workspace. Which ones show comes from the pure `workspaceActions(me, ws)`; the server
 * re-checks each call. "Open read-only in ops" appears while the caller holds a live break-glass grant.
 */
export function WorkspaceActions({
  me,
  ws,
  onOpenQuotas,
}: {
  me: PlatformMeDTO;
  ws: PlatformWorkspaceDetailDTO;
  onOpenQuotas: () => void;
}) {
  const client = usePlatform();
  const router = useRouter();
  const actions = workspaceActions(me, ws);
  const [dialog, setDialog] = React.useState<Exclude<WorkspaceAction, "quotas"> | null>(null);
  const close = (o: boolean) => !o && setDialog(null);
  const hasGrant = ws.activeGrants.some((g) => g.userId === me.userId && g.state === "active");

  const act = (path: string, body: unknown, done: string) => async () => {
    await client.post(`/v1/platform/workspaces/${ws.id}/${path}`, body);
    toast.success(done);
    router.refresh();
  };

  return (
    <div className="flex flex-wrap items-center gap-2" data-slot="workspace-actions">
      {actions.includes("suspend") && (
        <Button variant="outline" size="sm" onClick={() => setDialog("suspend")}>
          Suspend
        </Button>
      )}
      {actions.includes("resume") && (
        <Button variant="outline" size="sm" onClick={() => setDialog("resume")}>
          Resume
        </Button>
      )}
      {actions.includes("quotas") && (
        <Button variant="outline" size="sm" onClick={onOpenQuotas}>
          Edit quotas
        </Button>
      )}
      {actions.includes("break_glass") && (
        <Button variant="outline" size="sm" onClick={() => setDialog("break_glass")}>
          Request break-glass
        </Button>
      )}
      {actions.includes("break_glass") && hasGrant && (
        <Button asChild variant="outline" size="sm">
          <a href={opsUrl(`/${ws.slug}`)} target="_blank" rel="noreferrer">
            Open read-only in ops
          </a>
        </Button>
      )}
      {actions.includes("delete") && (
        <Button variant="destructive" size="sm" onClick={() => setDialog("delete")}>
          Delete
        </Button>
      )}
      {actions.includes("restore") && (
        <Button variant="outline" size="sm" onClick={() => setDialog("restore")}>
          Restore
        </Button>
      )}

      <ReasonConfirmDialog
        open={dialog === "suspend"}
        onOpenChange={close}
        title={`Suspend ${ws.name}`}
        description="Members lose access and background work holds until the workspace is resumed."
        confirmLabel="Suspend"
        destructive
        onConfirm={({ reason }) => act("suspend", { reason }, "Workspace suspended")()}
      />
      <ReasonConfirmDialog
        open={dialog === "resume"}
        onOpenChange={close}
        title={`Resume ${ws.name}`}
        confirmLabel="Resume"
        onConfirm={({ reason }) => act("resume", { reason }, "Workspace resumed")()}
      />
      <ReasonConfirmDialog
        open={dialog === "delete"}
        onOpenChange={close}
        title={`Delete ${ws.name}`}
        description="The workspace and its data are purged after the retention window. Until then it can be restored."
        confirmLabel="Delete workspace"
        destructive
        requiredText={ws.slug}
        onConfirm={({ reason, typed }) => act("delete", { confirmSlug: typed, reason }, "Workspace scheduled for deletion")()}
      />
      <ReasonConfirmDialog
        open={dialog === "restore"}
        onOpenChange={close}
        title={`Restore ${ws.name}`}
        description="Brings the workspace back as suspended. Resume it afterwards."
        confirmLabel="Restore"
        onConfirm={({ reason }) => act("restore", { reason }, "Workspace restored")()}
      />
      <BreakGlassDialog
        open={dialog === "break_glass"}
        onOpenChange={close}
        workspaceId={ws.id}
        workspaceSlug={ws.slug}
      />
    </div>
  );
}
