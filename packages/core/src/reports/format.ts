// Unit formats and IST freshness text for the report page. Pure.
import type { ReportDefinition } from "@wb/types";

export type MeasureUnit = "hours" | "percent" | "count" | "number";

const HOUR_SECONDS = 3600;

/** The unit of a measure of the definition: percent, hours (`divideBy` 3600), count, or a plain number. */
export function unitOf(measure: ReportDefinition["measures"][number] | undefined): MeasureUnit {
  if (!measure) return "number";
  if (measure.fn === "percent") return "percent";
  if (measure.fn === "count" || measure.fn === "distinct") return "count";
  if ("divideBy" in measure && measure.divideBy === HOUR_SECONDS) return "hours";
  return "number";
}

const one = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const plain = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** Hours and percent to 1 decimal place; counts as integers; other numbers to at most 2 places. Empty for null. */
export function formatMeasure(value: unknown, unit: MeasureUnit): string {
  if (value === null || value === undefined || value === "") return "";
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  switch (unit) {
    case "hours":
      return one.format(n);
    case "percent":
      return `${one.format(n)}%`;
    case "count":
      return whole.format(n);
    default:
      return plain.format(n);
  }
}

const IST = "Asia/Kolkata";
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: IST, year: "numeric", month: "2-digit", day: "2-digit" });

/** "06:02" for an instant, read in Asia/Kolkata; null when it is not a date. */
export function istClock(iso: string): string | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : clock.format(d);
}

const dayName = new Intl.DateTimeFormat("en-GB", { timeZone: IST, weekday: "short", day: "numeric", month: "short" });

/** "06:02" for today (IST), "Thu 1 Oct 06:02" for another day. */
function istShown(iso: string, now: string | Date | undefined): string | null {
  const t = istClock(iso);
  if (t === null) return null;
  const d = new Date(iso);
  const today = now === undefined ? new Date() : new Date(now);
  if (dayKey.format(d) === dayKey.format(today)) return t;
  return `${dayName.format(d).replace(",", "")} ${t}`;
}

function istWhen(iso: string, relativeTo?: string | Date | null): string | null {
  const t = istClock(iso);
  if (t === null) return null;
  if (relativeTo && dayKey.format(new Date(iso)) !== dayKey.format(new Date(relativeTo))) return `${dayName.format(new Date(iso)).replace(",", "")} ${t}`;
  return t;
}

export interface FreshnessInput {
  refreshedAt: string | null;
  nextRefreshAt: string | null;
  /** The last refresh failed (the report status, known to report managers). */
  failed: boolean;
  /** The rows result says the data is older than the report's schedule allows. */
  stale: boolean;
  failedAt: string | null;
  /** The current instant (default: now); the date is shown when `refreshedAt` is on another IST day. */
  now?: string | Date;
}

export interface Freshness {
  tone: "ok" | "warning";
  text: string;
}

/** The header line: "Refreshed 06:02 IST · next 07:00 IST", or a warning (spec §10.2). */
export function freshnessText(f: FreshnessInput): Freshness {
  const shown = f.refreshedAt ? istShown(f.refreshedAt, f.now) : null;
  if (f.failed) {
    const at = f.failedAt ? istShown(f.failedAt, f.now) : null;
    const head = at ? `Refresh failed at ${at} IST` : "Refresh failed";
    return { tone: "warning", text: shown ? `${head}; showing data from ${shown} IST` : `${head}; no data yet` };
  }
  if (!shown) return { tone: "warning", text: "Not refreshed yet" };
  if (f.stale) return { tone: "warning", text: `Data may be out of date; last refreshed ${shown} IST` };
  const next = f.nextRefreshAt ? istWhen(f.nextRefreshAt, f.now ?? new Date()) : null;
  return { tone: "ok", text: next ? `Refreshed ${shown} IST · next ${next} IST` : `Refreshed ${shown} IST` };
}
