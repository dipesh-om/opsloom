/**
 * Bounds of the dry runs and comparison reports (Track R Tasks 27 and 29). Injected (`RULE_REPORT_LIMITS`) so the
 * integration tests can shrink them; production always uses `DEFAULT_RULE_REPORT_LIMITS`.
 */
export interface RuleReportLimits {
  /** A dry run reads at most this many rows (spec §6.5), in pages of `impactPage`. */
  impactMaxRows: number;
  impactPage: number;
  /** A dry run stops evaluating after this long and says it sampled (a code rule runs in the shared pool). */
  impactBudgetMs: number;
  /** Rows of a table scanned per page by a comparison (ids by keyset). */
  comparePage: number;
  /** A comparison covers at most this many rows; a bigger table fails the report rather than holding the job for hours. */
  compareMaxRows: number;
  /** Differences kept per report; `counts` stay exact beyond it (a report that overflows cannot be signed off). */
  compareMaxDiffs: number;
  /** Differences for which other versions of the rule are tried as a cause (each try is a rule run per version). */
  compareCauseProbes: number;
}

export const DEFAULT_RULE_REPORT_LIMITS: Readonly<RuleReportLimits> = Object.freeze({
  impactMaxRows: 10_000,
  impactPage: 1000,
  impactBudgetMs: 20_000,
  comparePage: 5000,
  compareMaxRows: 500_000,
  compareMaxDiffs: 10_000,
  compareCauseProbes: 1000,
});

export const RULE_REPORT_LIMITS = Symbol('RULE_REPORT_LIMITS');
