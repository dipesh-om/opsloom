// Row checks (Track R Task 48, spec §7.1.4): evaluates a table's checks on the merged row. Pure of Nest and of the
// database: the caller hands over how one check is evaluated (`CheckEvaluator`, bound to a transaction and a row).
import type { RowCheck, RuleEvalErrorCode, RuleIssue } from '@wb/types';

/** What evaluating one check on the row gave: the value, the rule's own errors, and every column the check read. */
export interface CheckEvaluation {
  value: unknown;
  errors: { code: RuleEvalErrorCode }[];
  reads: readonly string[];
}

/**
 * Evaluates one check. With `skipped` it must NOT run the rule (a runner failure of a skipped check cannot abort the write) and
 * only reports the columns the check reads. A failure of the evaluation machinery itself (the code runner down, the database) must throw: it is
 * never a pass, and the write aborts. A check with no version in force on the row's date returns `value: null` with a
 * `not_in_force` error.
 */
export type CheckEvaluator = (check: RowCheck, skipped?: boolean) => Promise<CheckEvaluation>;

export interface RowCheckOutcome {
  /** The failed block checks, with the message shown (the check's own text, never a value of the row). */
  block: { check: RowCheck; message: string; /** every column the check read when it ran (auto-bound inputs included) */ reads: readonly string[] }[];
  /** Every failed check as an issue (severity block or warn), in the table's order of checks. */
  issues: RuleIssue[];
  /** (Task 54) the columns every check read, passing or failing, by check key: a caller who cannot see one must not learn the check's result */
  reads?: Record<string, readonly string[]>;
}

/**
 * A check passes only when it evaluates to `true`. An error, an empty result or a result that is not a boolean fails it
 * (fail closed: a block check that cannot be evaluated refuses the write). The message is the check's own static text, so
 * nothing of a hidden column or value is in it.
 */
export async function evaluateRowChecks(checks: readonly RowCheck[], evaluate: CheckEvaluator, at: string, skip?: ReadonlySet<string>): Promise<RowCheckOutcome> {
  const out: RowCheckOutcome = { block: [], issues: [], reads: {} };
  for (const check of checks) {
    // a skipped check (the caller keeps or leaves out its issue) adds no block and no issue, but its reads are still reported
    if (skip?.has(check.key)) {
      out.reads![check.key] = (await evaluate(check, true)).reads;
      continue;
    }
    const r = await evaluate(check);
    out.reads![check.key] = r.reads;
    if (r.errors.length === 0 && r.value === true) continue;
    if (check.severity === 'block') out.block.push({ check, message: check.message, reads: r.reads });
    out.issues.push({
      kind: 'check',
      key: check.key,
      code: 'check_failed',
      message: check.message,
      severity: check.severity,
      columns: [...new Set([...check.columns, ...r.reads])],
      at,
    });
  }
  return out;
}
