// The async entry for every kind of rule: code rules go through a `CodeRunner`, the others through `evaluateRule`.
import type { RuleTrace } from '@wb/types';
import { runCodeRule, type CodeRuleOptions, type CodeRunner } from './code.ts';
import { evaluateRule, type EvaluateRuleOptions, type RuleVersionLike } from './evaluate-rule.ts';

export async function runRule(rule: RuleVersionLike, input: Record<string, unknown>, opts: EvaluateRuleOptions & { runner?: CodeRunner }): Promise<RuleTrace> {
  // A code rule always needs its date: runCodeRule refuses a missing one with invalid_argument.
  if (rule.definition.kind === 'code') return runCodeRule(rule, input, opts as CodeRuleOptions);
  return evaluateRule(rule, input, opts);
}
