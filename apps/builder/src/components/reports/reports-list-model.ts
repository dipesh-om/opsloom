// Row formatting of the reports list (spec §10.1: name, source, status, last refresh in IST, next refresh, rows).
// Pure: imported by the list component and `node --test`.
import type { ReportStatus, ReportSummaryDTO } from "../../lib/reports-dto.ts";
import { suggestKey } from "../../lib/keys.ts";
import { formatNumber } from "@wb/core/format";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** IST is UTC+5:30 all year (no daylight saving), so a fixed offset is exact. */
const IST_OFFSET_MS = 330 * 60_000;

/** `4 Oct 2026, 06:00 IST`; `Never` for null or an unparseable time. */
export function formatIst(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return "Never";
  const d = new Date(t + IST_OFFSET_MS);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} IST`;
}

const STATUS_LABELS: Record<ReportStatus, string> = { draft: "Draft", building: "Building", ready: "Ready", failed: "Failed", broken: "Broken", stale_definition: "Out of date" };
export const statusLabel = (status: ReportStatus): string => STATUS_LABELS[status];

export type ReportRowView = { source: string; status: string; lastRefresh: string; nextRefresh: string; rows: string };

export function reportRow(r: ReportSummaryDTO): ReportRowView {
  return {
    source: r.source,
    status: statusLabel(r.status),
    lastRefresh: formatIst(r.lastRefreshAt),
    nextRefresh: r.nextRefreshAt ? formatIst(r.nextRefreshAt) : "Not scheduled",
    rows: r.rows === null ? "–" : formatNumber(r.rows),
  };
}

/** Search by key or name. */
export function filterReports(reports: readonly ReportSummaryDTO[], q: string): ReportSummaryDTO[] {
  const needle = q.trim().toLowerCase();
  return reports.filter((r) => !needle || r.name.toLowerCase().includes(needle) || r.key.includes(needle));
}

/** A report key for a name: `^[a-z][a-z0-9]*(_[a-z0-9]+)*$`, 2-40 characters (`suggestKey` allows 63 and may give 1). */
export function suggestReportKey(name: string): string {
  let key = suggestKey(name).slice(0, 40).replace(/_+$/, "");
  if (key.length < 2) key = `${key || "k"}_1`;
  return key;
}
