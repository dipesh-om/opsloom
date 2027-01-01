// Shared display formatters for dates, times and currency. Pure; the clock is a parameter.
const UNITS: [number, string][] = [
  [60, "s"],
  [60, "m"],
  [24, "h"],
  [7, "d"],
];

/** `just now`, `5m ago`, `3h ago`, `2d ago`; older than a week is the date. A future time (clock skew) reads `just now`. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const seconds = Math.floor((now - t) / 1000);
  if (seconds < 45) return "just now";
  let n = seconds;
  for (const [size, unit] of UNITS) {
    if (n < size) return unit === "s" ? "just now" : `${n}${unit} ago`;
    n = Math.floor(n / size);
    if (unit === "d") break;
  }
  return new Date(t).toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => String(n).padStart(2, "0");
// One locale for numbers: Indian grouping (12,34,567). Dates are spelled out so `05/10/2026` is never read as mm/dd.
const LOCALE = "en-IN";
const numberFormat = new Intl.NumberFormat(LOCALE);

const day = (d: Date) => `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;

/** `YYYY-MM-DD` shown as `6 Oct 2026`, that calendar day, never converted through a time zone. Other text is returned as is. */
export function formatDate(v: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (!m) return v;
  return day(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

/** An instant shown in the browser's zone as `6 Oct 2026, 14:05`. Text that is not a date is returned as is. */
export function formatDateTime(v: string): string {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : `${day(d)}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** An instant shown as its calendar day in the browser's zone: `6 Oct 2026`. Text that is not a date is returned as is. */
export function formatInstantDate(v: string): string {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : day(d);
}

const numeric = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** `12,34,567`. Empty or missing is `""`; text that is not a number is returned as is. */
export function formatNumber(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  const n = numeric(v);
  return n === null ? String(v) : numberFormat.format(n);
}

/** Currency with an optional fixed number of decimals; an unknown currency code falls back to the plain number. */
export function formatCurrency(v: number, currency: string | undefined, precision?: number): string {
  try {
    return new Intl.NumberFormat(LOCALE, {
      style: "currency",
      currency: currency ?? "INR",
      ...(precision !== undefined ? { minimumFractionDigits: precision, maximumFractionDigits: precision } : {}),
    }).format(v);
  } catch {
    return String(v);
  }
}

/** `₹12,34,567.50`: rupees with two decimals unless another currency is named. Empty is `""`; text that is not a number is returned as is. */
export function formatMoney(v: unknown, currency = "INR"): string {
  if (v === null || v === undefined || v === "") return "";
  const n = numeric(v);
  return n === null ? String(v) : formatCurrency(n, currency, 2);
}
