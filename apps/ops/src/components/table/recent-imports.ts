// The last few CSV imports of a sync as the drawer lists them: newest first, with the outcome sentence and the counts.
import type { InflowRun } from "@wb/types";
import { panelWords } from "@wb/core/inflow-import/panel-words";
import { runCountsText, runOutcome } from "@wb/core/inflow-import/run-summary";

const LIMIT = 5;
const ACTIVE = new Set(["queued", "running", "paused"]);

/** A check says so in plain words: "Check finished", "Check: Failed: ...". */
const dryRunOutcome = (outcome: string): string => (outcome === "Finished" ? "Check finished" : `Check: ${outcome}`);

export type RecentImport = { id: string; startedAt: string | null; outcome: string; counts: string; active: boolean; check: boolean };

export function recentImports(runs: InflowRun[]): RecentImport[] {
  return runs
    .filter((r) => r.trigger === "csv")
    // a run with no start time is queued: the newest
    .sort((a, b) => {
      const x = a.startedAt ?? "\uffff";
      const y = b.startedAt ?? "\uffff";
      return x < y ? 1 : x > y ? -1 : 0;
    })
    .slice(0, LIMIT)
    .map((r) => ({ id: r.id, startedAt: r.startedAt, outcome: r.dryRun === true ? dryRunOutcome(runOutcome(r)) : runOutcome(r), counts: r.dryRun === true ? panelWords("ops").counts(r) : runCountsText(r), active: ACTIVE.has(r.status), check: r.dryRun === true }));
}
