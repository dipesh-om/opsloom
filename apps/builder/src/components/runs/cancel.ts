// Who may cancel a run (`POST /v1/runs/:id/cancel`: the starter or a monitor_runs holder; the server re-checks).
import { can, type MeDTO } from "@wb/core/permissions";
import type { CancelRunRequest, RunSummaryDTO } from "@wb/types";

export function canCancelRun(me: Pick<MeDTO, "userId" | "role" | "permissions">, run: Pick<RunSummaryDTO, "status" | "startedBy">): boolean {
  if (run.status !== "running") return false;
  return (run.startedBy !== null && run.startedBy === me.userId) || can(me, "monitor_runs");
}

/** The request body: `{}` or `{reason}` (the schema is strict, so no other shape is sent). */
export function cancelBody(reason: string): CancelRunRequest {
  const r = reason.trim();
  return r ? { reason: r } : {};
}
