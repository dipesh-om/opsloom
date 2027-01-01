// Leaf module (imports only zod): shared by cells.ts (RowDTO.ruleIssues) and rules.ts without an import cycle.
import { z } from 'zod';

export const RuleEvalErrorCodeEnum = z.enum([
  'missing_input',
  'type_mismatch',
  'division_by_zero',
  'invalid_argument',
  'unknown_rule',
  'not_in_force',
  'call_depth',
  'call_loop',
  'code_rule_call',
  'limit',
  'code_error',
  'code_timeout',
  'output_type',
  'no_match',
  'calc_loop',
]);
export type RuleEvalErrorCode = z.infer<typeof RuleEvalErrorCodeEnum>;

export const RuleIssueSchema = z.strictObject({
  kind: z.enum(['calc', 'check']),
  key: z.string(),
  /**
   * `computing`: the cell of a calculated column whose first fill (`calc_backfill`) has not reached the row yet.
   * `locked_stale`: a recompute or a changed-calc backfill left the row alone because its workflow state locks the column (or one it
   * reads); the stored value may not follow the current rule or calc until the lock is lifted and the row is recomputed.
   */
  code: z.union([RuleEvalErrorCodeEnum, z.literal('check_failed'), z.literal('computing'), z.literal('locked_stale')]),
  message: z.string(),
  severity: z.enum(['block', 'warn']).optional(),
  rule: z.strictObject({ key: z.string(), versionNo: z.number().int().nullable() }).optional(),
  /** A check issue: every column the check names or reads. The issue is shown only to a reader who sees them all. */
  columns: z.array(z.string()).optional(),
  at: z.string(),
});
export type RuleIssue = z.infer<typeof RuleIssueSchema>;
