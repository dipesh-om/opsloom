/** The text a blanked (k_min) measure cell shows: words, not an empty cell, so a screen reader and a sighted reader both know why. */
export const TOO_FEW_TEXT = "(too few)";

/** Row key carrying the measure keys blanked in that row; the `\u0000` prefix cannot collide with a report column key. */
export const SUPPRESSED_KEY = "\u0000suppressed";

type Row = Record<string, unknown>;

/** Attach each row's blanked measure keys (`ReportRowsResult.suppressed`, parallel to `rows`) to the row; rows are returned as-is when nothing is blanked. */
export function withSuppressed(rows: Row[], suppressed: (string[] | undefined)[] | undefined): Row[] {
  if (!suppressed) return rows;
  return rows.map((r, i) => (suppressed[i]?.length ? { ...r, [SUPPRESSED_KEY]: suppressed[i] } : r));
}

/** Whether the measure `key` is blanked in `row`. */
export function isSuppressed(row: Row, key: string): boolean {
  const s = row[SUPPRESSED_KEY];
  return Array.isArray(s) && s.includes(key);
}

/** What a reader sees for a read the k_min rules refuse (any other failure keeps the caller's own text). */
export function kMinErrorText(err: unknown): string | null {
  const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  if (code === "k_min_fixed_view") return "This report is shown as saved for your role: you cannot regroup, filter or compare it.";
  if (code === "cell_too_small") return "This group has too few entries to be shown.";
  return null;
}
