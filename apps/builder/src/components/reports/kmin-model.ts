// The Access panel's hidden-measure override editor (k_min), as pure functions. The server is the authority
// (floor, owner/admin rule, ratio-percent pairs); these only shape the request and say what is wrong before it is sent.
import { REPORT_LIMITS } from "@wb/types";
import type { ReportAccessDTO, ReportDefinition } from "../../lib/reports-dto.ts";

export type Override = ReportAccessDTO["overrides"][number];
type Measure = ReportDefinition["measures"][number];

/** Measures an override can cover: count, sum, avg and percent (min, max and distinct reveal a single value, so they are refused). */
export const OVERRIDABLE_FNS: ReadonlySet<string> = new Set(["count", "sum", "avg", "percent"]);
export const overridableMeasures = (def: ReportDefinition): Measure[] => def.measures.filter((m) => OVERRIDABLE_FNS.has(m.fn));

/** The stored k of (measure, role): a number, `null` (blanking off, set by an owner or admin), or `undefined` when there is no override. */
export function kOf(overrides: readonly Override[], measureKey: string, roleKey: string): number | null | undefined {
  return overrides.find((o) => o.measureKey === measureKey && o.roleKey === roleKey)?.kMin;
}

/** The overrides with (measure, role) set to `kMin` (added or changed), or removed when `kMin` is `undefined`. Pure; order kept. */
export function setOverride(overrides: readonly Override[], measureKey: string, roleKey: string, kMin: number | null | undefined): Override[] {
  const same = (o: Override) => o.measureKey === measureKey && o.roleKey === roleKey;
  if (kMin === undefined) return overrides.filter((o) => !same(o));
  return overrides.some(same) ? overrides.map((o) => (same(o) ? { ...o, kMin } : o)) : [...overrides, { measureKey, roleKey, kMin }];
}

/**
 * The measures a ratio percent needs overridden with it (its numerator and denominator, same role): the server answers 422 when
 * only the percent is covered, so setting the percent sets them too; removing it leaves them (they may be wanted on their own).
 */
export function percentCompanions(def: ReportDefinition, measureKey: string): string[] {
  const m = def.measures.find((x) => x.key === measureKey);
  return m && m.fn === "percent" && "numerator" in m ? [m.numerator, m.denominator] : [];
}

/** Set (measure, role) and, for a ratio percent, its numerator and denominator (kept if they already have an override). */
export function setOverrideWithCompanions(def: ReportDefinition, overrides: readonly Override[], measureKey: string, roleKey: string, kMin: number): Override[] {
  let out = setOverride(overrides, measureKey, roleKey, kMin);
  for (const c of percentCompanions(def, measureKey)) if (kOf(out, c, roleKey) === undefined) out = setOverride(out, c, roleKey, kMin);
  return out;
}

export type KInput = { ok: true; value: number; belowFloor?: boolean } | { ok: false; message: string };

/**
 * One k field: empty means "the workspace floor" (sent as that number: `null` is "no blanking" on the server and is for an owner
 * or admin only); otherwise a whole number from `kMinMin` to `kMinMax`. Below the floor is allowed here (an owner or admin may
 * lower it; the server refuses anyone else), `belowFloor` says so.
 */
export function parseK(text: string, floor: number): KInput {
  const t = text.trim();
  if (t === "") return { ok: true, value: floor };
  if (!/^\d+$/.test(t)) return { ok: false, message: "Enter a whole number" };
  const n = Number(t);
  if (n < REPORT_LIMITS.kMinMin || n > REPORT_LIMITS.kMinMax) return { ok: false, message: `Enter a number from ${REPORT_LIMITS.kMinMin} to ${REPORT_LIMITS.kMinMax}` };
  return n < floor ? { ok: true, value: n, belowFloor: true } : { ok: true, value: n };
}

/**
 * The k to save when the field is committed (blur or Enter), or `null` when there is nothing to save: blanking is not on, the text
 * is invalid, the value is the stored one, or blanking is off (stored `null`) and the field is empty. The last case matters: an
 * empty field would parse to the floor, so a focus and blur on a measure whose blanking an owner switched off would switch it on.
 */
export function commitK(on: boolean, stored: number | null | undefined, text: string, floor: number): number | null {
  if (!on) return null;
  if (stored === null && text.trim() === "") return null;
  const p = parseK(text, floor);
  return p.ok && p.value !== stored ? p.value : null;
}

/** The workspace floor from its settings (`settings.reports.kMinFloor`), the default when unset or unreadable. */
export function floorOf(settings: { reports?: { kMinFloor?: number } } | null | undefined): number {
  const f = settings?.reports?.kMinFloor;
  return typeof f === "number" && Number.isInteger(f) && f >= REPORT_LIMITS.kMinMin ? f : REPORT_LIMITS.kMinFloor;
}

const PROBLEM_TEXT: Record<string, string> = {
  override_floor: "Only an owner or admin can set a k below the workspace floor or turn blanking off.",
  override_aggregate: "Only count, sum, average and percent measures can be blanked.",
  override_ratio_inputs: "A ratio percent needs its numerator and denominator blanked for the same role.",
  duplicate_override: "This measure already has a setting for this role.",
  override_measure_where_dimension: "A measure filtered on a column the report groups by cannot be blanked.",
  override_source_conflict: "Another report over the same column already blanks it for this role with another setting.",
  unknown_measure: "This measure is not in the saved definition. Save the definition first.",
};

/**
 * Why a save of the overrides failed, in words: the problem codes of a 422/403 (`details.problems[].code`) and the 403 reason
 * for a definition guarded by overrides. `null` for any other error (the caller shows its generic title).
 */
export function overrideErrorText(err: unknown): string | null {
  const details = err && typeof err === "object" ? (err as { details?: unknown }).details : undefined;
  if (!details || typeof details !== "object") return null;
  const d = details as { problems?: unknown; reason?: unknown };
  if (d.reason === "definition_changed_overridden") return "Only an owner, an admin or someone who can read every column of this report can change its small-group settings.";
  if (!Array.isArray(d.problems)) return null;
  const texts = [...new Set(d.problems.map((p) => (p && typeof p === "object" ? PROBLEM_TEXT[(p as { code?: string }).code ?? ""] : undefined)).filter((t): t is string => !!t))];
  return texts.length ? texts.join(" ") : null;
}

/** The roles that hold an override, and how many, for the panel's summary line. */
export function overrideSummary(overrides: readonly Override[]): { roles: number; rows: number } {
  return { roles: new Set(overrides.map((o) => o.roleKey)).size, rows: overrides.length };
}
