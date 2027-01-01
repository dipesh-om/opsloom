import type { CommitEffect } from '@wb/types';
import { isExprValue } from '../../common/expr-value';
import { ledgerExprSlots } from '../ledger/ledger-post-validate';

/** One expression of a commit effect that runs through the evaluator, with where it sits relative to the effect (`condition`, `values.<col>`, …). */
export interface EffectExpr {
  path: string;
  expr: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Every expression of one commit effect that the engine evaluates, so the rule loading at run time (`transitionExprs`), the
 * operator check at save (`validateGraph`) and the rule usages a publish records (`graphRuleRefs`) see the same set: the
 * condition, a `ledger_post`'s `{expr}` slots, each `{expr}` value, each `{expr}` entry of a fired transition's `input` (what
 * `renderFiredInput` evaluates), and, for a `for_each`, the same of its inner effect under `effect.`. Unset slots are left out.
 */
export function effectExprs(e: Partial<Pick<CommitEffect, 'kind' | 'condition' | 'ledger' | 'values' | 'input' | 'effect'>>, at = ''): EffectExpr[] {
  const p = (suffix: string): string => (at === '' ? suffix : `${at}.${suffix}`);
  const out: EffectExpr[] = [];
  if (e.condition !== undefined && e.condition !== null) out.push({ path: p('condition'), expr: e.condition });
  for (const s of ledgerExprSlots(e as Pick<CommitEffect, 'kind' | 'ledger'>)) out.push({ path: p(s.suffix), expr: s.expr });
  if (isRecord(e.values)) for (const [col, v] of Object.entries(e.values)) if (isExprValue(v)) out.push({ path: p(`values.${col}`), expr: v.expr });
  if (isRecord(e.input)) for (const [name, v] of Object.entries(e.input)) if (isExprValue(v)) out.push({ path: p(`input.${name}`), expr: v.expr });
  if (isRecord(e.effect)) out.push(...effectExprs(e.effect as Partial<CommitEffect>, p('effect')));
  return out;
}
