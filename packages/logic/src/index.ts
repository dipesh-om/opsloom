// The public surface of @wb/logic: the evaluator, the rule kinds, the text form and the parity runner. No I/O.
export * from './decimal.ts';
export { evaluate, LOGIC_OPERATORS_V2, resolvePath, resolveLegacyPath } from './eval/evaluate.ts';
export type { EvalMode, EvalOptions, EvalResult, RuleSource, RuleVersionLike } from './eval/evaluate.ts';
export { inferType, isAssignableType, columnRuleType } from './types/check.ts';
export type { InferredType, TypeEnv } from './types/check.ts';
export { evaluateRule } from './rules/evaluate-rule.ts';
export { runRule } from './rules/run-rule.ts';
export { collectRuleCalls } from './rules/calls.ts';
export { validateRule } from './rules/validate.ts';
export { ruleDeclarations } from './rules/declarations.ts';
export { printExpr } from './text/print.ts';
export { parseExpr } from './text/parse.ts';
export { runParityCase, expected as expectedParityResult, canonical as canonicalParityValue, PARITY_AS_OF } from './parity/run-case.ts';
export type { ParityCase, ParityResult } from './parity/run-case.ts';
export { MAX_RULE_TESTS_RUN, runRuleTests, valuesEqual } from './rules/tests.ts';
export type { TestRun } from './rules/tests.ts';
