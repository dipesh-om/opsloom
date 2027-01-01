import type { RuleSource } from '@wb/logic';
import type { CommitEffect, RuleRef, RuleTrace } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { todayIn } from '../rules/dto';
import { effectExprs } from './effect-exprs';
import { isExprValue } from '../../common/expr-value';
import { calleesOf, type RuleResolver } from '../rules/rule-resolver';
import type { RulesService } from '../rules/rules.service';

// Track R Task 55: what the engine's evaluation sites need to run a `{rule: [...]}` call. A transition resolves ONE source
// (every rule its expressions call, and their callees, as of the transition date in the workspace time zone) and the sites
// share it. An expression with no rule call needs none, so a transition without one reads nothing extra from the database.

/** What an evaluator error may tell a client: its code and where, never its message (which can quote input values the reader may not see). */
export function safeRuleErrors(errors: readonly { code: string; path?: string; rule?: string; limit?: string }[]): { code: string; path?: string; rule?: string; limit?: string }[] {
  return errors.map((e) => ({ code: e.code, ...(e.path !== undefined ? { path: e.path } : {}), ...(e.rule !== undefined ? { rule: e.rule } : {}), ...(e.limit !== undefined ? { limit: e.limit } : {}) }));
}

/** The rules an evaluation can call, as of one date; `traces` collects the traces of the rules called (a dry run). */
export interface EngineRuleEnv {
  rules?: RuleSource;
  asOf?: string;
  traces?: RuleTrace[];
  /** The workspace time zone (set with `rules`), to read a transform's `asOf` value as a date. */
  tz?: string | null;
  /** Rules as of another date than `asOf` (a rule transform with its own `asOf`): its own short read; unset in a plain unit setup. */
  sourceAt?: (refs: RuleRef[], asOf: string) => Promise<RuleSource>;
}

/** Resolves the env for expressions inside the caller's own transaction; undefined (and no read) when none calls a rule. */
export type RuleEnvLoader = (tx: Transaction<DB>, ws: string, exprs: readonly unknown[], opts?: { trace?: boolean }) => Promise<EngineRuleEnv | undefined>;

/** The distinct rules called anywhere in `exprs`. */
export function engineRuleRefs(exprs: readonly unknown[]): RuleRef[] {
  const seen = new Map<string, RuleRef>();
  for (const c of calleesOf(exprs)) seen.set(`${c.key}|${c.version ?? ''}`, c.version === undefined ? { key: c.key } : { key: c.key, version: c.version });
  return [...seen.values()];
}

/** The call of a rule transform as an expression (`{rule: [key, {}, {version}]}`), so the callees of the rule are found like any other call. */
const transformCall = (t: Record<string, unknown>): unknown => ({ rule: [t.rule, {}, ...(typeof t.pin === 'number' ? [{ version: t.pin }] : [])] });

/**
 * Every expression of a transition that runs through the evaluator: check rules, pre-call pass rules, every expression of each
 * commit effect (`effectExprs`: conditions, ledger slots, `{expr}` values and fired inputs, a for_each's inner effect), and
 * (Task 56) for a rule transform its own call and the `{expr}` sources of its inputs.
 */
export function transitionExprs(t: { checks?: unknown; pre_calls?: unknown; commit_effects?: unknown; transforms?: unknown }): unknown[] {
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  const effects = list(t.commit_effects).flatMap((e) => effectExprs(e as Partial<CommitEffect>).map((x) => x.expr));
  const transforms = list(t.transforms).flatMap((x) => {
    if (typeof x.rule !== 'string') return [];
    const inputs = x.inputs !== null && typeof x.inputs === 'object' ? Object.values(x.inputs as Record<string, unknown>) : [];
    return [transformCall(x), ...inputs.filter(isExprValue).map((v) => v.expr)];
  });
  return [...list(t.checks).map((c) => c.rule), ...list(t.pre_calls).map((c) => c.pass), ...effects, ...transforms].filter((e) => e !== undefined && e !== null);
}

export function makeRuleEnvLoader(resolver: RuleResolver, rules: RulesService): RuleEnvLoader {
  return async (tx, ws, exprs, opts) => {
    const refs = engineRuleRefs(exprs);
    if (refs.length === 0) return undefined;
    const tz = await rules.zone(tx, ws);
    const asOf = todayIn(tz);
    const source = await resolver.sourceFor(tx, ws, refs.map((ref) => ({ ref, asOf })));
    return { rules: source, asOf, tz, ...(opts?.trace ? { traces: [] } : {}) };
  };
}

/** (Task 56) The rule environment of a start's effects (their conditions and `{expr}` values); undefined without a loader or when no rule is called. */
export async function startEffectRuleEnv(load: RuleEnvLoader | undefined, tx: Transaction<DB>, ws: string, effects: readonly unknown[]): Promise<EngineRuleEnv | undefined> {
  const exprs = transitionExprs({ commit_effects: effects });
  if (!load || engineRuleRefs(exprs).length === 0) return undefined;
  return load(tx, ws, exprs);
}

/**
 * The traces a dry run may show the caller: a trace carries the inputs, intermediate values and result of a rule, which the
 * engine evaluates over every column of the row. They are shown only when the caller sees every column of that row (`row`, as
 * the caller may see it, has as many columns as `rowValues`, all of them); otherwise they are left out.
 */
export function visibleTraces(env: EngineRuleEnv | undefined, row: { values: Record<string, unknown> } | null, rowValues: Record<string, unknown> | null): RuleTrace[] | undefined {
  if (!env?.traces) return undefined;
  if (rowValues !== null && (row === null || Object.keys(row.values).length < Object.keys(rowValues).length)) return undefined;
  return env.traces;
}
