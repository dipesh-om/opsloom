import { cn } from "@wb/ui/lib/utils";
import type { JobDTO, RunStatus } from "@wb/types";
import { jobBadge, runStatusBadge, type Tone } from "./badges";

const TONE: Record<Tone, string> = {
  info: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  success: "bg-success-subtle text-success-foreground",
  danger: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  warning: "bg-warning-subtle text-warning-foreground",
  muted: "bg-muted text-muted-foreground",
};

const base = "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap";

export function RunStatusBadge({ status, className }: { status: RunStatus; className?: string }) {
  const b = runStatusBadge(status);
  return (
    <span data-testid="run-status" data-status={status} className={cn(base, TONE[b.tone], className)}>
      {b.label}
    </span>
  );
}

export function JobStatusBadge({ job, className }: { job: Pick<JobDTO, "status" | "deadReason">; className?: string }) {
  const b = jobBadge(job);
  return (
    <span data-testid="job-status" data-status={job.status} title={b.detail ?? undefined} className={cn(base, TONE[b.tone], className)}>
      {b.label}
    </span>
  );
}
