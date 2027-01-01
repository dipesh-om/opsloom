import type { ReportDiffRow } from "@wb/types";

// Pure helpers of the diff view (CE-L4): labels, and the sign of an exact decimal delta without turning it into a float.

export const DIFF_SHOW = [
  { value: "diff", label: "Everything that differs" },
  { value: "changed", label: "Changed values" },
  { value: "only_a", label: "Only in this report" },
  { value: "only_b", label: "Only in the other report" },
  { value: "all", label: "All keys" },
] as const;

export type DiffShow = (typeof DIFF_SHOW)[number]["value"];

const STATUS_LABEL: Record<ReportDiffRow["status"], string> = {
  only_a: "Only in this report",
  only_b: "Only in the other",
  changed: "Changed",
  same: "Same",
};

export const diffStatusLabel = (status: ReportDiffRow["status"]): string => STATUS_LABEL[status];

/** A key value as shown: the server sends text, or null for the empty key. */
export const diffKeyLabel = (v: string | null | undefined): string => (v === null || v === undefined ? "(empty)" : v === "" ? "(blank)" : v);

/**
 * The sign of an exact decimal string: -1, 0 or 1; null when there is no delta (a side is missing).
 * Decided from the text, so a 20-digit amount keeps its sign and `-0.00` is zero.
 */
export function deltaSign(delta: string | null | undefined): -1 | 0 | 1 | null {
  if (delta === null || delta === undefined) return null;
  const t = delta.trim();
  if (!/^[+-]?\d+(\.\d+)?$/.test(t)) return null;
  if (!/[1-9]/.test(t)) return 0;
  return t.startsWith("-") ? -1 : 1;
}

/** A delta for display: an explicit `+` for an increase (the server's `-` is kept); empty when missing. */
export function deltaText(delta: string | null | undefined, format: (v: string) => string): string {
  const sign = deltaSign(delta);
  if (sign === null) return "";
  const t = delta!.trim();
  return sign > 0 ? `+${format(t.replace(/^\+/, ""))}` : format(t);
}

/**
 * An exact decimal for display, grouped by text so no digit is lost to a float (a 20-digit amount, a delta of 0.001).
 * Indian grouping for rupees, thousands otherwise; the fraction digits pass through unchanged (rupees pad to two).
 * Anything that is not a plain decimal is returned as it came.
 */
export function formatExactDecimal(value: string, opts: { currency?: boolean; suffix?: string } = {}): string {
  const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) return value;
  const [, sign, int = "0", frac = ""] = m;
  const grouped = opts.currency ? int.replace(/\B(?=(\d{2})*\d{3}$)/g, ",") : int.replace(/\B(?=(\d{3})+$)/g, ",");
  const digits = opts.currency ? frac.padEnd(2, "0") : frac;
  const body = `${opts.currency ? "₹" : ""}${grouped}${digits ? `.${digits}` : ""}${opts.suffix ?? ""}`;
  return sign === "-" ? `-${body}` : body;
}
