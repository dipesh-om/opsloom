// Cron schedules (5 fields: minute hour day-of-month month day-of-week), as pg_cron accepts them for initiators and
// Inflow syncs. UX-only validation: the server (`private.schedule_invoker`, Inflow's schedule check) is the authority
// and refuses an invalid cron with 422 `validation_failed`. Inflow schedule presets are below.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

type Field = { min: number; max: number; names?: string[]; nameBase?: number };
/** Vixie cron (pg_cron): a step is 1 to the number of values in the field; a larger one is refused here (it would fire once). */
const stepMax = (f: Field) => f.max - f.min + 1;
const FIELDS: Field[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { min: 0, max: 7, names: WEEKDAYS, nameBase: 0 },
];

function value(text: string, f: Field): number | null {
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n >= f.min && n <= f.max ? n : null;
  }
  const at = f.names?.indexOf(text.toLowerCase()) ?? -1;
  return at >= 0 ? at + (f.nameBase ?? 0) : null;
}

function part(text: string, f: Field): boolean {
  const [range, step, ...extra] = text.split("/");
  if (extra.length > 0 || range === undefined || range === "") return false;
  if (step !== undefined && !(/^\d+$/.test(step) && Number(step) >= 1 && Number(step) <= stepMax(f))) return false;
  if (range === "*") return true;
  const ends = range.split("-");
  if (ends.length === 1) return step === undefined && value(ends[0]!, f) !== null;
  if (ends.length !== 2) return false;
  const a = value(ends[0]!, f);
  const b = value(ends[1]!, f);
  return a !== null && b !== null && a <= b;
}

/** A valid 5-field cron: `*`, numbers, month and weekday names, ranges `a-b`, lists `a,b`, and steps (a star or a range, then a slash and a number). */
export function isValidCron(cron: string): boolean {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((text, n) => text.split(",").every((p) => part(p, FIELDS[n]!)));
}

/**
 * The presets the schedule picker offers (Task 13). NOTE (interface gap, nothing changed): 02 §5 freezes a different
 * `INFLOW_SCHEDULE_PRESETS` (5, 15, 30 minutes, hourly, every 6 hours, daily at 00:00, weekly); the plan's Task 13 lists
 * these five. Both are valid crons for the server, so the difference is only in what the picker offers.
 */
export const SCHEDULE_PRESETS: { label: string; cron: string }[] = [
  { label: "Every 5 minutes", cron: "*/5 * * * *" },
  { label: "Every 15 minutes", cron: "*/15 * * * *" },
  { label: "Hourly", cron: "0 * * * *" },
  { label: "Daily at 02:00", cron: "0 2 * * *" },
  { label: "Weekdays at 09:00", cron: "0 9 * * 1-5" },
];

/** Trimmed and single-spaced, the form the server stores and compares. */
export const normalizeCron = (cron: string): string => cron.trim().split(/\s+/).join(" ");

/** The preset's label for a cron, else the cron itself. */
export function describeCron(cron: string): string {
  const c = normalizeCron(cron);
  return SCHEDULE_PRESETS.find((p) => p.cron === c)?.label ?? c;
}
