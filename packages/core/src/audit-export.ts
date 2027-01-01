import type { AuditExportFormat } from "@wb/types";

/** The viewer's filters; empty ones are not sent. */
export type AuditExportFilters = Record<string, string | undefined>;

/** The most rows one export serves (the server refuses a wider range). */
export const AUDIT_EXPORT_MAX_ROWS = 1_000_000;

const pad = (n: number): string => String(n).padStart(2, "0");

/** A `datetime-local` input value (`YYYY-MM-DDTHH:mm`, local time) for a date. */
export function toLocalInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The dialog's starting range: the last 24 hours. */
export function defaultAuditRange(now: Date = new Date()): { from: string; to: string } {
  return { from: toLocalInput(new Date(now.getTime() - 24 * 3600 * 1000)), to: toLocalInput(now) };
}

/**
 * The instant the export ends. An end the user never touched is not the minute the dialog opened in (the server's end is
 * that minute, so the rows written since, such as the previous export's own, fall outside) but the next minute at export
 * time. It is an instant, not a local `datetime-local` string: in the repeated hour of a DST fall-back the string names
 * two instants and the first would be sent.
 */
export function auditRangeEnd(range: { to: string }, toEdited: boolean, now: Date = new Date()): Date {
  return toEdited ? new Date(range.to) : new Date(Math.floor((now.getTime() + 60_000) / 60_000) * 60_000);
}

/** Why the range cannot be exported yet, or null. Both ends are required (an export is never "everything"). */
export function auditRangeError(from: string, to: string): string | null {
  if (!from || !to) return "Choose both a start and an end.";
  const a = new Date(from).getTime();
  const b = new Date(to).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return "Enter a valid start and end.";
  if (a > b) return "The start must not be after the end.";
  return null;
}

/** The export request's query: the viewer's filters (blanks dropped), the range as ISO instants (`end` overrides the range's end), the format. */
export function auditExportParams(filters: AuditExportFilters, range: { from: string; to: string }, format: AuditExportFormat, end?: Date): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(filters)) if (v !== undefined && v.trim() !== "") out[k] = v.trim();
  out.from = new Date(range.from).toISOString();
  out.to = (end ?? new Date(range.to)).toISOString();
  out.format = format;
  return out;
}

/** What Download sends: the range as typed, except an end the user never touched, which is computed now. */
export function auditExportRequest(filters: AuditExportFilters, range: { from: string; to: string }, toEdited: boolean, format: AuditExportFormat, now: Date = new Date()): Record<string, string> {
  return auditExportParams(filters, range, format, auditRangeEnd(range, toEdited, now));
}
