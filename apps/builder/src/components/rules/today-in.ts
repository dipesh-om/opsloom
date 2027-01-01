// "Today" as a calendar date in a workspace's IANA timezone (pure; the server uses the workspace zone, UTC when unset).
import { today } from "./local-run.ts";

/** `YYYY-MM-DD` of `at` in `timeZone`; an unknown or missing zone falls back to UTC (`today`). */
export function todayIn(timeZone: string | null | undefined, at: Date = new Date()): string {
  if (!timeZone) return today(at);
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
    const get = (t: string) => parts.find((p) => p.type === t)?.value;
    const y = get("year");
    const m = get("month");
    const d = get("day");
    return y && m && d ? `${y.padStart(4, "0")}-${m}-${d}` : today(at);
  } catch {
    return today(at);
  }
}
