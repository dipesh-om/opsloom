import type { CommitEffect } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { isExprValue } from '../../../../common/expr-value';
import { evalLegacy } from '../../../../common/logic/legacy';
import { renderMapping } from '../../templates';
import { safeRuleErrors, type EngineRuleEnv } from '../../rule-support';

/**
 * One value of an effect: a template (`renderMapping`) or `{expr: JsonLogic}` (Track R Task 56) evaluated over the same root in
 * legacy mode with the transition's rules, giving a value of any type. An expression that errors throws `422 rule_error`, which
 * rolls the whole transition back; the message carries the error code only, never the values. `name` says which value it was.
 */
export function renderValue(e: Pick<CommitEffect, 'key'>, name: string, v: unknown, root: unknown, rules?: EngineRuleEnv): unknown {
  if (!isExprValue(v)) return renderMapping(v, root);
  const r = evalLegacy(v.expr, root, { dialect: 'forms', ...(rules?.rules ? { rules: rules.rules } : {}), ...(rules?.asOf ? { asOf: rules.asOf } : {}) });
  if (rules?.traces && r.calls) rules.traces.push(...r.calls);
  if (r.errors.length > 0) throw new PlatformError('rule_error', `Effect "${e.key}": the value of "${name}" could not be evaluated (${r.errors[0]!.code})`, { effect: e.key, column: name, errors: safeRuleErrors(r.errors) });
  return r.value === undefined ? null : r.value;
}

/**
 * The input a `fire_transition` effect hands the fired transition: each `input` entry rendered like an effect value (template or
 * `{expr}`) over `root`. No `input` is `{}`, exactly what the fired transition got before the field existed.
 */
export function renderFiredInput(e: CommitEffect, root: unknown, rules?: EngineRuleEnv): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e.input ?? {})) out[k] = renderValue(e, `input.${k}`, v, root, rules);
  return out;
}
