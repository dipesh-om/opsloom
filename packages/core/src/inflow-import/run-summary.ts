// What a run's counts and outcome say, as one line each. Pure; shared by the builder's run history and the ops import panel.
import type { InflowRun } from "@wb/types";

const truncate = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);

export function runCountsText(r: Pick<InflowRun, "rowsInserted" | "rowsUpdated" | "rowsUnchanged" | "rowsFailed">): string {
  return `inserted ${r.rowsInserted} · updated ${r.rowsUpdated} · unchanged ${r.rowsUnchanged} · failed ${r.rowsFailed}`;
}

/** One sentence for the run's state. The error text is the server's; it may quote an upstream response, so it is cut short. */
export function runOutcome(r: Pick<InflowRun, "status" | "pages" | "rowsFailed" | "error">): string {
  switch (r.status) {
    case "queued":
      return "Waiting to start";
    case "running":
      return `Running: page ${r.pages}`;
    case "paused":
      return "Paused: waiting for capacity, it resumes by itself";
    case "succeeded":
      return "Finished";
    case "partial":
      return `Finished with ${r.rowsFailed} failed ${r.rowsFailed === 1 ? "row" : "rows"}`;
    case "failed":
      return r.error ? `Failed: ${truncate(r.error, 300)}` : "Failed";
    case "cancelled":
      return "Cancelled";
  }
}
