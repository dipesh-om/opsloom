/** Pure helpers behind the chart blocks (kept free of React/recharts so they are unit-testable). */

export const MAX_SERIES = 12;
export const OTHER_KEY = "Other";

export type ChartRow = Record<string, string | number | null | undefined>;

export type CappedData = { rows: ChartRow[]; series: string[]; /** Key of the folded series, when folding happened. */ otherKey?: string };

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};

/**
 * Keeps the `max` series with the largest absolute total and folds the rest into one
 * "Other" series (summed per row). Row keys other than the series (the x key) are kept.
 */
export function capSeries(rows: ChartRow[], series: string[], xKey: string, max = MAX_SERIES): CappedData {
  if (series.length <= max) return { rows, series };
  const totals = new Map(series.map((s) => [s, rows.reduce((t, r) => t + num(r[s]), 0)]));
  const ranked = [...series].sort((a, b) => Math.abs(totals.get(b)!) - Math.abs(totals.get(a)!) || series.indexOf(a) - series.indexOf(b));
  const keep = new Set(ranked.slice(0, max));
  const kept = series.filter((s) => keep.has(s));
  const folded = series.filter((s) => !keep.has(s));
  let otherKey = OTHER_KEY;
  for (let n = 2; series.includes(otherKey); n++) otherKey = `${OTHER_KEY} (${n})`;
  const out = rows.map((r) => {
    const next: ChartRow = {};
    for (const [k, v] of Object.entries(r)) if (k === xKey || keep.has(k)) next[k] = v;
    next[otherKey] = folded.reduce((t, s) => t + num(r[s]), 0);
    return next;
  });
  return { rows: out, series: [...kept, otherKey], otherKey };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** True when every x value is an ISO date or timestamp string. */
export function isDateAxis(values: unknown[]): boolean {
  return values.length > 0 && values.every((v) => typeof v === "string" && ISO_DATE.test(v) && !Number.isNaN(Date.parse(v)));
}

export function chooseChartKind(xValues: unknown[]): "line" | "bar" {
  return isDateAxis(xValues) ? "line" : "bar";
}

const DASHES = [undefined, "6 3", "2 3"] as const;
/** Line dash pattern for series `i`, so series differ by more than colour. */
export function seriesDash(i: number): string | undefined {
  return DASHES[i % DASHES.length];
}

/** Compact axis tick: 1200 -> "1.2K", 2500000 -> "2.5M". Non-numbers (category ticks) pass through. */
export function formatTick(n: number): string {
  if (typeof n !== "number") return String(n);
  const units = [[1e9, "B"], [1e6, "M"], [1e3, "K"], [1, ""]] as const;
  const found = units.findIndex(([div]) => Math.abs(n) >= div);
  for (let i = found < 0 ? units.length - 1 : found; i >= 0; i--) {
    const [div, suffix] = units[i]!;
    const v = Number((n / div).toFixed(2));
    // 999999 rounds to 1000K: use the next unit up instead.
    if (Math.abs(v) < 1000 || i === 0) return `${v}${suffix}`;
  }
  return String(n);
}

/** Default accessible name for a chart. */
export function chartSummary(rows: ChartRow[], series: string[], xKey: string): string {
  const head = `Chart of ${series.join(", ")} by ${xKey}`;
  if (rows.length === 0) return `${head}, no data`;
  const count = `${head}, ${rows.length} point${rows.length === 1 ? "" : "s"}`;
  const first = rows[0]![xKey];
  const last = rows[rows.length - 1]![xKey];
  return first == null || last == null ? count : `${count}, ${first} to ${last}`;
}
