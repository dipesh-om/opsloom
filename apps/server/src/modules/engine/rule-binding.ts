// Track R Task 56: how a workflow version binds the rules it calls. Pure of Nest and the database: the usages a publish
// records (`graphRuleRefs`), and the check of a rule transform against the rule it runs (`transformProblems`), which
// validate (against the version in force) and the `workflow_version` caller check (against a new version) share.
import { collectRuleCalls, columnRuleType, isAssignableType } from '@wb/logic';
import type { ColumnDTO, CommitEffect, Problem, RuleDefinition, RuleType, RuleTransform } from '@wb/types';
import { bindingProblems } from '../rules/caller-checks';
import type { UsageRef } from '../rules/usages';
import { effectExprs } from './effect-exprs';
import type { GraphSnapshot } from './graph.repo';

type Transition = GraphSnapshot['transitions'][number];

const err = (code: string, message: string, path?: string): Problem => ({ level: 'error', code, message, ...(path !== undefined ? { path } : {}) });

/** One expression of the graph that can call a rule, with where it sits. */
export interface GraphExpr {
  path: string;
  expr: unknown;
}

/** The expressions of a list of effects (`effectExprs`, for_each inner effects and fired inputs included), each with its path under `base`. */
const effectsExprs = (effects: readonly CommitEffect[] | undefined, base: string): GraphExpr[] => (effects ?? []).flatMap((e) => effectExprs(e, `${base}.${e.key}`));

export const isRuleTransformDef = (x: Transition['transforms'][number]): x is RuleTransform => 'rule' in x;

/** Every expression of a version that is evaluated with rules available. */
export function graphExprs(g: GraphSnapshot): GraphExpr[] {
  const out: GraphExpr[] = [];
  for (const t of g.transitions) {
    const at = `transitions.${t.key}`;
    for (const c of t.checks) out.push({ path: `${at}.checks.${c.key}`, expr: c.rule });
    for (const p of t.preCalls) out.push({ path: `${at}.preCalls.${p.key}.pass`, expr: p.pass });
    out.push(...effectsExprs(t.commitEffects, `${at}.commitEffects`));
    for (const x of t.transforms) {
      if (!isRuleTransformDef(x)) continue;
      for (const [name, src] of Object.entries(x.inputs ?? {})) if ('expr' in src) out.push({ path: `${at}.transforms.${x.key}.inputs.${name}`, expr: src.expr });
    }
  }
  for (const e of g.emitters) out.push({ path: `emitters.${e.id}.condition`, expr: e.condition });
  out.push({ path: 'binding.startCondition', expr: g.binding?.startCondition });
  for (const c of g.version.startChecks ?? []) out.push({ path: `startChecks.${c.key}`, expr: c.rule });
  for (const c of g.binding?.startChecks ?? []) out.push({ path: `binding.startChecks.${c.key}`, expr: c.rule });
  out.push(...effectsExprs(g.binding ? g.binding.startEffects : g.version.startEffects, 'startEffects'));
  return out.filter((e) => e.expr !== undefined && e.expr !== null);
}

/** The rule usages of a version (`rule_usages`, kind `workflow_version`): each call inside an expression, and each rule transform's own rule. */
export function graphRuleRefs(g: GraphSnapshot): UsageRef[] {
  const refs: UsageRef[] = [];
  for (const e of graphExprs(g)) {
    for (const c of collectRuleCalls({ kind: 'expression', body: e.expr } as Pick<RuleDefinition, 'kind' | 'body'>)) {
      refs.push({ ruleKey: c.key, path: `${e.path}${c.path}`, pin: c.version ?? null });
    }
  }
  for (const t of g.transitions) {
    for (const x of t.transforms) if (isRuleTransformDef(x)) refs.push({ ruleKey: x.rule, path: `transitions.${t.key}.transforms.${x.key}`, pin: typeof x.pin === 'number' ? x.pin : null });
  }
  return refs;
}

const describe = (t: unknown): string => (typeof t === 'string' ? t : t !== null && typeof t === 'object' && 'list' in t ? `a list of ${describe((t as { list: unknown }).list)}` : 'a record');

/**
 * The problems of one rule transform against the definition of the rule it runs: a code rule, an input the rule does not
 * declare, a required input (no default) that is not mapped, an output that is not a record or lacks a mapped field, and
 * (when the bound table's columns are known) a field whose type does not fit the column it is mapped to.
 */
export function transformProblems(x: RuleTransform, def: RuleDefinition | null, path: string, columns: readonly ColumnDTO[] | null): Problem[] {
  if (!def) return [err('unknown_rule', `Rule "${x.rule}" ${typeof x.pin === 'number' ? `has no published version ${x.pin}` : 'has no published version'}`, path)];
  if (def.kind === 'code') return [err('rule_code_unsupported', `Rule "${x.rule}" is a code rule, which a transform cannot call`, path)];
  const out: Problem[] = [];
  const mapped = x.inputs ?? {};
  for (const name of Object.keys(mapped)) if (!Object.hasOwn(def.inputs, name)) out.push(err('unknown_input', `Rule "${x.rule}" has no input "${name}"`, `${path}.inputs.${name}`));
  for (const [name, d] of Object.entries(def.inputs)) {
    if (d.required && (d.default === undefined || d.default === null) && !Object.hasOwn(mapped, name)) {
      out.push(err('missing_input', `Rule "${x.rule}" needs the input "${name}", and this transform does not map it`, `${path}.inputs`));
    }
  }
  // a {column} input names a column of the bound table, and its type fits the input the rule declares
  if (columns) {
    const cols = new Map(columns.map((c) => [c.key, c]));
    for (const [name, src] of Object.entries(mapped)) {
      if (!('column' in src) || 'link' in src) continue;
      const col = cols.get(src.column);
      if (!col) {
        out.push(err('unknown_column', `Input "${name}" reads column "${src.column}", which the table does not have`, `${path}.inputs.${name}`));
        continue;
      }
      const decl = def.inputs[name]?.type;
      if (decl === undefined) continue;
      const from = columnRuleType(col.type);
      if (!isAssignableType(from, decl)) out.push(err('type_mismatch', `Input "${name}" needs ${describe(decl)}, but column "${col.key}" (${col.type}) is ${describe(from)}`, `${path}.inputs.${name}`));
    }
  }
  const outType: RuleType = def.output.type;
  if (typeof outType === 'string' || !('record' in outType)) {
    out.push(err('transform_output', `Rule "${x.rule}" gives ${describe(outType)}, and a transform needs a record`, path));
    return out;
  }
  const byKey = new Map((columns ?? []).map((c) => [c.key, c]));
  for (const [field, target] of Object.entries(x.map ?? {})) {
    const ft = outType.record[field];
    if (ft === undefined) {
      out.push(err('unknown_output_field', `Rule "${x.rule}" gives no field "${field}"`, `${path}.map.${field}`));
      continue;
    }
    if (!('column' in target)) continue;
    const col = byKey.get(target.column);
    if (!col) continue;
    const to = columnRuleType(col.type);
    if (!isAssignableType(ft, to)) out.push(err('type_mismatch', `Field "${field}" gives ${describe(ft)}, but column "${col.key}" (${col.type}) is ${describe(to)}`, `${path}.map.${field}`));
  }
  return out;
}

/** What a call with an `{expr}` input or an inline expression has wrong against a new version of `key`: the shared binding check, for the caller check. */
export const expressionBinding = (expr: unknown, key: string, decls: RuleDefinition['inputs']): Problem[] =>
  bindingProblems({ kind: 'expression', body: expr } as unknown as RuleDefinition, key, decls);
