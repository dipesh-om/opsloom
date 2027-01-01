import type { WorkspaceStatus } from "@wb/types";
import { StatusBadge as Badge, type StatusTone } from "@wb/ui/blocks/status-badge";

const TONE: Record<WorkspaceStatus, StatusTone> = { active: "success", suspended: "warning", deleting: "danger" };

export function StatusBadge({ status }: { status: WorkspaceStatus }) {
  return (
    <Badge tone={TONE[status]} data-status={status}>
      {status}
    </Badge>
  );
}
