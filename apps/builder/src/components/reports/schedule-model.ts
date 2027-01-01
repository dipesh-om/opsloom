// Report schedules (spec §7.5, §10.1): a 5-field cron always read in IST, shown with its UTC time and next runs, at
// least 15 minutes apart. Pure: imported by the schedule panel and `node --test`.

const IST_OFFSET_MIN = 330;
const MIN_INTERVAL_MIN = 15;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export const SCHEDULE_PRESETS: { label: string; cron: string | null }[] = [
  { label: "Not scheduled", cron: null },
  { label: "Every day at 06:00", cron: "0 6 * * *" },
  { label: "Weekdays at 08:00", cron: "0 8 * * 1-5" },
  { label: "Every Monday at 06:00", cron: "0 6 * * 1" },
  { label: "Every 4 hours", cron: "0 */4 * * *" },
  { label: "Every hour", cron: "0 * * * *" },
];

type Field = { any: boolean; values: Set<number> };

function parseField(src: string, min: number, max: number, wrap7 = false): Field | null {
  const values = new Set<number>();
  let any = false;
  for (const part of src.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) return null;
    let lo = min;
    let hi = max;
    if (m[1] !== "*") {
      const [a, b] = m[1].split("-").map(Number);
      lo = a;
      hi = b ?? (m[2] ? max : a);
      if (lo < min || hi > (wrap7 ? 7 : max) || lo > hi) return null;
    } else if (!m[2]) any = true;
    for (let v = lo; v <= hi; v += step) values.add(wrap7 && v === 7 ? 0 : v);
  }
  return { any, values };
}

type Parsed = { minute: Field; hour: Field; dom: Field; month: Field; dow: Field };

function parseCron(cron: string): Parsed | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const minute = parseField(f[0], 0, 59);
  const hour = parseField(f[1], 0, 23);
  const dom = parseField(f[2], 1, 31);
  const month = parseField(f[3], 1, 12);
  const dow = parseField(f[4], 0, 6, true);
  return minute && hour && dom && month && dow ? { minute, hour, dom, month, dow } : null;
}

/** The next `count` runs after `from` (never `from` itself), as instants; the cron's fields are IST wall time. */
export function nextRuns(cron: string, from: Date, count: number): Date[] {
  const p = parseCron(cron);
  if (!p) return [];
  const out: Date[] = [];
  const minutes = [...p.minute.values].sort((a, b) => a - b);
  const hours = [...p.hour.values].sort((a, b) => a - b);
  // IST wall clock as a UTC-shifted date: its UTC getters read IST fields.
  const start = new Date(from.getTime() + IST_OFFSET_MIN * 60_000);
  const dayStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  for (let d = 0; d <= 800 && out.length < count; d++) {
    const day = new Date(dayStart + d * 86_400_000);
    const domOk = p.dom.values.has(day.getUTCDate());
    const dowOk = p.dow.values.has(day.getUTCDay());
    // Standard cron: when both day fields are restricted, either may match.
    const dayOk = !p.dom.any && !p.dow.any ? domOk || dowOk : p.dom.any && p.dow.any ? true : !p.dom.any ? domOk : dowOk;
    if (!p.month.values.has(day.getUTCMonth() + 1) || !dayOk) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const instant = day.getTime() + (h * 60 + m) * 60_000 - IST_OFFSET_MIN * 60_000;
        if (instant > from.getTime() && out.length < count) out.push(new Date(instant));
      }
    }
  }
  return out;
}

export type CronCheck = { ok: true } | { ok: false; error: string };

/** Valid 5-field cron whose runs are at least 15 minutes apart. */
export function checkCron(cron: string): CronCheck {
  if (!parseCron(cron)) return { ok: false, error: "Not a valid schedule: five fields (minute, hour, day of month, month, day of week)" };
  const runs = nextRuns(cron, new Date("2026-01-01T00:00:00Z"), 60);
  if (runs.length === 0) return { ok: false, error: "This schedule never runs" };
  for (let i = 1; i < runs.length; i++) {
    if (runs[i].getTime() - runs[i - 1].getTime() < MIN_INTERVAL_MIN * 60_000) return { ok: false, error: `Runs must be at least ${MIN_INTERVAL_MIN} minutes apart` };
  }
  return { ok: true };
}

const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** `Every day at 06:00 IST (00:30 UTC)`; a UTC time on the day before says which day. */
export function describeCron(cron: string | null): string {
  if (!cron) return "Not scheduled";
  const p = parseCron(cron);
  if (!p) return "Not a valid schedule";
  const f = cron.trim().split(/\s+/);
  const every = (i: number) => f[i] === "*";
  if (f[0].startsWith("*/") && every(1) && every(2) && every(3) && every(4) && p.minute.values.size > 1) return `Every ${f[0].slice(2)} minutes`;
  if (f[0] === "0" && every(1) && every(2) && every(3) && every(4)) return "Every hour, on the hour";
  if (f[0] === "0" && f[1].startsWith("*/") && every(2) && every(3) && every(4)) return `Every ${f[1].slice(2)} hours, on the hour`;
  const single = p.minute.values.size === 1 && p.hour.values.size === 1 && !f[1].includes("*") && !f[0].includes("*");
  if (single && every(2) && every(3)) {
    const ist = [...p.hour.values][0] * 60 + [...p.minute.values][0];
    const utc = (((ist - IST_OFFSET_MIN) % 1440) + 1440) % 1440;
    const dayBefore = ist < IST_OFFSET_MIN;
    const at = (day?: number) => `at ${hhmm(ist)} IST (${dayBefore && day !== undefined ? `${DAYS[(day + 6) % 7]} ` : ""}${hhmm(utc)} UTC)`;
    if (every(4)) return `Every day ${at()}`;
    if (f[4] === "1-5") return `Every weekday ${at()}`;
    if (p.dow.values.size === 1) {
      const day = [...p.dow.values][0];
      return `Every ${DAYS[day]} ${at(day)}`;
    }
  }
  return "Custom schedule (IST)";
}
