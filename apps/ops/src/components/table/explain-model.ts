// The pure side of the ops grid's rule markers: which of a row's rule issues belong to a cell, and whether they block. The explain
// sheet's own lines live in `@wb/core/rules/explain-model`.
import type { RowDTO, RuleIssue } from "@wb/types";

/** Column types the grid right-aligns (the same set as the table grid's own). */
const RIGHT_ALIGNED = ["number", "currency", "auto_number"];
export const isRightAligned = (type: string): boolean => RIGHT_ALIGNED.includes(type);

/** The row's rule issues that belong to a cell: its own calc's, and the checks that name or read the column. */
export function cellIssues(row: Pick<RowDTO, "ruleIssues">, columnKey: string): RuleIssue[] {
  const all = Array.isArray(row.ruleIssues) ? row.ruleIssues : [];
  return all.filter((i) => (i.kind === "calc" && i.key === columnKey) || (i.kind === "check" && Array.isArray(i.columns) && i.columns.includes(columnKey)));
}

/** Whether a cell's issues include a real failure (not a first fill in progress, not a value a state lock keeps). */
export function issuesBlock(issues: RuleIssue[]): boolean {
  return issues.some((i) => (i.kind === "calc" ? i.code !== "computing" && i.code !== "locked_stale" : i.severity === "block"));
}
