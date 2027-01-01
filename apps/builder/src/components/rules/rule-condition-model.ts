// The mode of a `RuleConditionEditor` follows its value: a value that is exactly one rule call is shown as that call, any
// other non-empty value (condition rows, or JSON the picker can't read as a call) is shown as rows so it is never hidden
// behind the rule picker, and an empty value keeps the mode the user chose.
import { ruleCallOf } from "./rule-call.ts";

export type ConditionMode = "rows" | "rule";

export function resyncMode(mode: ConditionMode, value: unknown): ConditionMode {
  if (value === null || value === undefined) return mode;
  return ruleCallOf(value) ? "rule" : "rows";
}
