// Status badges for runs and jobs. Pure: copy and tone live here, colours in the components.
import type { JobDTO, RunStatus } from "@wb/types";

export type Tone = "info" | "success" | "danger" | "warning" | "muted";
export type Badge = { label: string; tone: Tone };

const RUN: Record<RunStatus, Badge> = {
  running: { label: "Running", tone: "info" },
  completed: { label: "Completed", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "muted" },
};

export function runStatusBadge(status: RunStatus): Badge {
  return RUN[status] ?? { label: String(status), tone: "muted" };
}

const DEAD_REASON: Record<NonNullable<JobDTO["deadReason"]>, string> = {
  max_attempts: "Retries used up",
  max_age: "Too old to run",
  dead_job: "Marked dead",
  reconcile_failed: "Could not be reconciled",
  permanent: "Failed permanently",
};

/** Why a job died, in words; a reason this build doesn't know reads as a generic "Gave up". */
export function deadReasonLabel(reason: JobDTO["deadReason"] | null | undefined): string | null {
  if (reason === null || reason === undefined) return null;
  return DEAD_REASON[reason] ?? "Gave up";
}

export type JobBadge = Badge & { detail: string | null };

export function jobBadge(job: Pick<JobDTO, "status" | "deadReason">): JobBadge {
  switch (job.status) {
    case "pending":
      return { label: "Pending", tone: "info", detail: null };
    case "done":
      return { label: "Done", tone: "success", detail: null };
    case "failed":
      return { label: "Failed", tone: "warning", detail: null };
    case "dead":
      return { label: "Dead", tone: "danger", detail: deadReasonLabel(job.deadReason) };
  }
}
