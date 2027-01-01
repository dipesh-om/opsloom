import type { RunSummaryDTO, TableWorkflowDTO } from "@wb/types";

/**
 * Whether "Start" is offered. With no state yet: a manual start. With a state: only a restart, allowed when the binding's
 * restart policy is `when_final` and the last run has completed (a run completes by reaching a final state; the panel DTO
 * does not expose the state kind, so the run status is the signal). A running, failed or cancelled run is never restarted here.
 */
export function canStart(binding: TableWorkflowDTO | undefined, run: RunSummaryDTO | null, state: string | null, startable: readonly string[] | undefined): boolean {
  if (!binding) return false;
  if (run && run.status === "running") return false;
  if (startable && !startable.includes(binding.workflowId)) return false;
  if (state === null || state === "") return binding.startPolicy === "manual";
  return binding.restartPolicy === "when_final" && run !== null && run.status === "completed";
}
