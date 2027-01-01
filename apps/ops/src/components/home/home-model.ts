import type { SlaRunDTO } from "@wb/types";

/** "7", or "200+" / "1,000+" when the count is a floor (more exist). Thousands are grouped, so the cap reads "1,000+". */
export function cappedCount(shown: number, hasMore: boolean): string {
  const n = shown.toLocaleString("en-US");
  return hasMore ? `${n}+` : n;
}

/** "3 h late", "40 min late", "due in 40 min", "due in 2 h", "due in 3 d". Minutes under 60, hours under 48, then days; rounded down; 0 reads "due now". */
export function dueLine(remainingMinutes: number): string {
  if (Math.abs(remainingMinutes) < 1) return "due now";
  const m = Math.abs(remainingMinutes);
  const span = m < 60 ? `${Math.floor(m)} min` : m < 60 * 48 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / (60 * 24))} d`;
  return remainingMinutes < 0 ? `${span} late` : `due in ${span}`;
}

/** Overdue first (most late first), then at risk (soonest first), cut to `limit`. */
export function dueSoonest<T extends Pick<SlaRunDTO, "remainingMinutes">>(breached: readonly T[], atRisk: readonly T[], limit: number): T[] {
  const byDue = (a: T, b: T) => a.remainingMinutes - b.remainingMinutes;
  return [...[...breached].sort(byDue), ...[...atRisk].sort(byDue)].slice(0, limit);
}

/** A run's name in lists: the record title the server sends (the same text Waiting shows), else "Workflow #n" (standalone run, or a record the caller cannot view). */
export function runName(run: { workflowName: string; runNo: number; recordTitle?: string | null }): string {
  return run.recordTitle || `${run.workflowName} #${run.runNo}`;
}

/** The first word of a name; "there" for an empty or missing name. */
export function firstName(fullName: string | null | undefined): string {
  return fullName?.trim().split(/\s+/)[0] || "there";
}

/** Whether the due-date tiles and block show at all: only when the workspace has any timed run. */
export function showsDue(anyTimedRun: boolean): boolean {
  return anyTimedRun;
}
