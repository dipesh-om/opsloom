// What the type-change and constraint dialogs show for a dry-run result. Pure, unit-tested.
import { LIMITS, type ChangeColumnTypeResult, type ConstraintChangeResult, type SelectOption, isRecord } from "@wb/types";

/**
 * A type change applies only when nothing fails to convert; otherwise the builder must choose `forceNull`
 * (clear the values that can't be converted). `warnLarge` is the spec's above-100k-rows warning.
 */
export function typeChangeView(r: ChangeColumnTypeResult): {
  canApply: boolean;
  needsForceNull: boolean;
  warnLarge: boolean;
  sample: { rowId: string; value: unknown }[];
} {
  return {
    canApply: r.ok && r.failures.length === 0,
    needsForceNull: r.failures.length > 0,
    warnLarge: r.warnings.includes("large_table") || r.rowCount > LIMITS.typeChangeWarnRows,
    sample: r.failures,
  };
}

export function constraintView(r: ConstraintChangeResult): { applied: boolean; violatorCount: number } {
  return { applied: r.applied, violatorCount: r.violators.length };
}

/** What a dry run was made for: the target type and, for a select target, its choices. */
export type PreviewKey = { type: string; choices?: SelectOption[] };

/** Whether a preview made for `made` still describes the current selection `cur` (a late response never does if it was edited since). */
export function previewMatches(made: PreviewKey | null, cur: PreviewKey): boolean {
  if (!made || made.type !== cur.type) return false;
  return JSON.stringify(made.choices ?? null) === JSON.stringify(cur.choices ?? null);
}

/** The server samples at most this many failing or violating rows and reports no total. */
const SAMPLE_CAP = 20;

/** `1 row`, `3 rows`, and `20 or more rows` at the sample cap (the real total is unknown). */
export function countLabel(n: number, one: string, many: string): string {
  if (n >= SAMPLE_CAP) return `${SAMPLE_CAP} or more ${many}`;
  return `${n} ${n === 1 ? one : many}`;
}


/** An apply-time `conversion_failed {failures}` as a preview (the rows failed after the dry run), or null. */
export function refusalPreview(code: string | undefined, details: unknown, prev: ChangeColumnTypeResult): ChangeColumnTypeResult | null {
  if (code !== "conversion_failed" || !isRecord(details) || !Array.isArray(details.failures) || details.failures.length === 0) return null;
  return { ok: false, rowCount: prev.rowCount, failures: details.failures as ChangeColumnTypeResult["failures"], warnings: prev.warnings };
}

/** An apply-time `constraint_violators {violators}` as a constraint result, or null. */
export function constraintRefusal(code: string | undefined, details: unknown): ConstraintChangeResult | null {
  if (code !== "constraint_violators" || !isRecord(details) || !Array.isArray(details.violators)) return null;
  return { applied: false, violators: details.violators as ConstraintChangeResult["violators"] };
}

/**
 * Copy for refusals whose catalog title hides the cause: a conversion with no failing rows (no conversion exists
 * between the types) and a unique index the target type can't carry.
 */
export function refusalText(code: string | undefined, details: unknown, fallback: string, from: string, to: string): string {
  if (code === "conversion_failed" && isRecord(details) && Array.isArray(details.failures) && details.failures.length === 0) {
    return `Can't convert ${from} to ${to}`;
  }
  if (code === "invalid_options" && isRecord(details) && details.reason === "unique_not_allowed") {
    return "This type can't be unique. Turn off Unique first, then try again.";
  }
  return fallback;
}
