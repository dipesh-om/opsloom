// What the run history and error panels say about an Inflow run. Pure: the components only lay it out.
import type { InflowRun, InflowRunError, InflowRunStatus, InflowSync } from "@wb/types";
import { PlatformHttpError } from "@wb/types";
import { describeError } from "../../lib/errors.ts";
import { runCountsText, runOutcome } from "@wb/core/inflow-import/run-summary";

export { runCountsText, runOutcome };

/** Statuses a run ends in; `queued`, `running` and `paused` are still in progress. */
export const TERMINAL_STATUSES: readonly InflowRunStatus[] = ["succeeded", "partial", "failed", "cancelled"];

export const isActiveRun = (status: InflowRunStatus): boolean => !TERMINAL_STATUSES.includes(status);

/** Cancel is for a run in progress, and only for someone who may manage Inflow (02 §3: `manage_inflow`). */
export const canCancelRun = (run: Pick<InflowRun, "status">, canManage: boolean): boolean => canManage && isActiveRun(run.status);

const truncate = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);

const TRIGGER_LABELS: Record<string, string> = { manual: "Manual", schedule: "Schedule", webhook: "Webhook", csv: "CSV import" };
/** The run's trigger in words (`InflowRun.trigger` is a free string in 02); one this build does not know is shown as sent, cut short.
 * A CSV check (a dry run) says so: its counts are what an import WOULD do, and it must not read as the import itself. */
export const runTriggerLabel = (t: string, dryRun = false): string => (dryRun ? "CSV check (nothing written)" : (TRIGGER_LABELS[t] ?? truncate(t, 24)));

export function cursorText(r: Pick<InflowRun, "cursorBefore" | "cursorAfter">): string {
  if (r.cursorBefore === null && r.cursorAfter === null) return "-";
  return `${r.cursorBefore ?? "start"} → ${r.cursorAfter ?? "unchanged"}`;
}

/** "5 s" or "2 min 5 s"; null while the run has not both started and finished (or the clock says it ended before it began). */
export function runDuration(r: Pick<InflowRun, "startedAt" | "finishedAt">): string | null {
  if (!r.startedAt || !r.finishedAt) return null;
  const ms = Date.parse(r.finishedAt) - Date.parse(r.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

const PAGE = 20;
const CAP = 100;
/** The history shows a page of runs and grows by a page each time the person asks for older ones, up to a cap. */
export const historyLimit = (extraPages: number): number => Math.min(CAP, PAGE * (Math.max(0, extraPages) + 1));

// ------------------------------------------------------------------------------------------------ errors

const REASON_MAX = 300;
const SAMPLE_MAX = 500;
const REF_MAX = 80;
const GROUPS_MAX = 20;
const EXAMPLES_MAX = 5;

type ErrorGroup = { reason: string; count: number; items: { id: string; rowRef: string; sample: unknown }[]; more: number };
export type ErrorSummary = { groups: ErrorGroup[]; total: number; hiddenGroups: number };

/**
 * The errors of a run (the server sends at most 1,000), grouped by reason: the count, then a few examples each. The lists are
 * capped so a run with thousands of failures stays readable. Reasons and row refs come from the server and are cut short.
 */
export function errorGroups(errors: InflowRunError[]): ErrorSummary {
  const byReason = new Map<string, InflowRunError[]>();
  for (const e of errors) {
    const list = byReason.get(e.reason);
    if (list) list.push(e);
    else byReason.set(e.reason, [e]);
  }
  const all = [...byReason.entries()].sort((a, b) => b[1].length - a[1].length);
  const groups = all.slice(0, GROUPS_MAX).map(([reason, list]): ErrorGroup => ({
    reason: truncate(reason, REASON_MAX),
    count: list.length,
    items: list.slice(0, EXAMPLES_MAX).map((e) => ({ id: e.id, rowRef: e.rowRef === null ? "-" : truncate(e.rowRef, REF_MAX), sample: e.sample })),
    more: Math.max(0, list.length - EXAMPLES_MAX),
  }));
  return { groups, total: errors.length, hiddenGroups: Math.max(0, all.length - GROUPS_MAX) };
}

/**
 * A sample record as compact JSON text, cut short. It may hold personal data: it is shown as escaped text only, never as
 * markup, never copied into a URL. Anything that cannot be serialised is described instead of thrown.
 */
export function sampleText(sample: unknown): string {
  if (sample === null || sample === undefined) return "";
  let text: string | undefined;
  try {
    text = JSON.stringify(sample);
  } catch {
    return "(not shown)";
  }
  if (text === undefined) return "(not shown)";
  return truncate(text, SAMPLE_MAX);
}

/**
 * Whether "Run now" applies: the sync is enabled, not a webhook sync (its source pushes) and not a CSV sync (it runs by importing
 * a file), the table is not archived, and the connection's kind is known. One rule for the list row and the panel.
 */
export const runnable = (sync: Pick<InflowSync, "trigger" | "enabled">, connectorKey: string | undefined, tableArchived: boolean): boolean =>
  !tableArchived && connectorKey !== undefined && connectorKey !== "csv" && sync.trigger !== "webhook" && sync.enabled;

/** Ids of runs that were active last time and are terminal now (their detail and badge must be refreshed once more). */
export const newlyFinished = (wasActive: ReadonlySet<string>, runs: Pick<InflowRun, "id" | "status">[]): string[] => runs.filter((r) => wasActive.has(r.id) && !isActiveRun(r.status)).map((r) => r.id);

/** A refusal in words: its title, plus the limit when the server names one (`quota_exceeded` details). */
export function refusalText(e: unknown): string {
  const title = describeError(e).title;
  if (e instanceof PlatformHttpError && e.code === "quota_exceeded" && typeof e.details === "object" && e.details !== null) {
    const d = e.details as { limit?: unknown; quota?: unknown };
    const parts = [typeof d.limit === "number" ? `limit ${d.limit}` : null, typeof d.quota === "string" ? d.quota : null].filter((x): x is string => x !== null);
    if (parts.length > 0) return `${title} (${parts.join(", ")})`;
  }
  return title;
}
