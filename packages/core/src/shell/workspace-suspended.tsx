"use client";

// The full-page state of a suspended workspace (02-interfaces.md §12.10, Track X): every tenant route answers
// `403 workspace_suspended`, except `GET …/me` (which says `workspaceStatus: 'suspended'`) and the platform-access
// routes, which stay open so the owner can still see and revoke platform access and decide hidden-column requests.
import * as React from "react";
import { usePathname } from "next/navigation";
import { PauseCircleIcon } from "lucide-react";
import type { WorkspaceStatus } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";

export function WorkspaceSuspendedPage({ reason }: { reason?: string | null }) {
  return (
    <div className="flex min-h-[60vh] items-center justify-center" data-testid="workspace-suspended">
      <EmptyState
        icon={<PauseCircleIcon />}
        title="This workspace is suspended"
        description={reason ? `The platform team suspended it: ${reason}` : "The platform team suspended it, so its data and workflows are unavailable for now. Contact support to have it resumed."}
      />
    </div>
  );
}

/**
 * Wraps a `[ws]` layout's page area: renders `WorkspaceSuspendedPage` in place of `children` while the workspace is
 * suspended, except on a path ending with one of `allow` (the builder's Settings → Platform access).
 */
export function SuspendedGate({
  status,
  reason,
  allow = [],
  children,
}: {
  status: WorkspaceStatus | undefined;
  reason?: string | null;
  allow?: readonly string[];
  children: React.ReactNode;
}) {
  const path = usePathname();
  if (status !== "suspended" || allow.some((a) => path === a || path.endsWith(a) || path.endsWith(`${a}/`))) return <>{children}</>;
  return <WorkspaceSuspendedPage reason={reason} />;
}
