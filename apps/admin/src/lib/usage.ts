import type { OutboxBacklogDTO, WorkspaceUsageDTO } from "@wb/types";
import type { StatusTone } from "@wb/ui/blocks/status-badge";
import { formatCount } from "./format.ts";

export type UsagePoint = { label: string; used: number; quota?: number };

/** A quota of 0 means unlimited, so it draws no limit line. */
const quotaOf = (q: number): number | undefined => (q > 0 ? q : undefined);

/** `2026-10-13` → `10-13`. */
export const dayLabel = (day: string): string => day.slice(5);

/** `2026-10-13T09:00:00.000Z` → `10-13 09h` (UTC, like every time in the console). */
export function hourLabel(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(5, 10)} ${d.toISOString().slice(11, 13)}h`;
}

export const dayPoints = (u: WorkspaceUsageDTO): UsagePoint[] =>
  u.days.map((d) => ({ label: dayLabel(d.day), used: d.rows, quota: quotaOf(u.quotas.rowsPerDay) }));

export const hourPoints = (u: WorkspaceUsageDTO): UsagePoint[] =>
  u.hours.map((h) => ({ label: hourLabel(h.hour), used: h.runs, quota: quotaOf(u.quotas.runsPerHour) }));

/** The chart rows: the used column is named `unit` ("Rows", "Runs") and the limit, if any, `Quota`. */
export const chartRows = (points: UsagePoint[], unit: string): Array<Record<string, string | number>> =>
  points.map((p) => ({ label: p.label, [unit]: p.used, ...(p.quota !== undefined ? { Quota: p.quota } : {}) }));

/** One sentence under the chart, so the numbers do not depend on reading the plot: `Peak 1,234 on 10-13 (25% of the 5,000 quota)`. */
export function peakSummary(points: UsagePoint[], noun: string): string {
  if (points.length === 0) return `No ${noun} recorded.`;
  let peak = points[0]!;
  for (const p of points) if (p.used > peak.used) peak = p;
  const total = points.reduce((n, p) => n + p.used, 0);
  if (total === 0) return `No ${noun} in this window.`;
  const quota = peak.quota;
  const against = quota ? ` (${Math.round((peak.used / quota) * 100)}% of the ${formatCount(quota)} quota)` : " (no quota set)";
  return `Peak ${formatCount(peak.used)} ${noun} at ${peak.label}${against}; ${formatCount(total)} in total.`;
}

/** How many buckets went over their quota. */
export const overQuota = (points: UsagePoint[]): number => points.filter((p) => p.quota !== undefined && p.used > p.quota).length;

/** Lag colour: a due message waiting a minute is worth a look, five is a problem. */
export function lagTone(seconds: number | null): StatusTone {
  if (seconds === null) return "neutral";
  if (seconds >= 300) return "danger";
  if (seconds >= 60) return "warning";
  return "success";
}

/** How many backlog rows have a pending message that has waited a minute or more. */
export const laggingCount = (rows: OutboxBacklogDTO[]): number => rows.filter((r) => (r.oldestPendingSeconds ?? 0) >= 60).length;
