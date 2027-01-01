// Who may retry which job. The server allows `failed | dead`; the builder offers dead jobs only (a failed job is still
// inside its retry policy and comes back by itself), and only to holders of monitor_runs (`POST /v1/jobs/:id/retry`).
import { can, type MeDTO } from "@wb/core/permissions";
import type { JobDTO } from "@wb/types";

type Holder = Pick<MeDTO, "role" | "permissions">;

export function canRetryJob(me: Holder, job: Pick<JobDTO, "status">): boolean {
  return can(me, "monitor_runs") && job.status === "dead";
}

/** Why Retry is not offered, or null when it is. */
export function retryHint(me: Holder, job: Pick<JobDTO, "status">): string | null {
  if (!can(me, "monitor_runs")) return "Retrying needs the monitor_runs permission";
  if (job.status !== "dead") return "Only dead jobs can be retried";
  return null;
}
