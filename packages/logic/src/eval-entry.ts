// The evaluator-only entry of @wb/logic: no rules, declarations or functions sandbox (so no @wb/functions / quickjs in a
// client bundle). Used by @wb/forms/logic.
export { evaluate, LOGIC_OPERATORS_V2, resolvePath, resolveLegacyPath } from './eval/evaluate.ts';
export type { EvalMode, EvalOptions, EvalResult } from './eval/evaluate.ts';
