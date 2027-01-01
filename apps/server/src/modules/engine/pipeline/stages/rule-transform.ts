import { evaluateRule, type RuleSource } from '@wb/logic';
import type { RuleAsOf, RuleInputSource, RuleRef, RuleTransform, Transform } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { evalLegacy } from '../../../../common/logic/legacy';
import { todayIn } from '../../../rules/dto';
import { engineRuleRefs, safeRuleErrors } from '../../rule-support';
import type { PipelineContext } from '../pipeline-context';
import { checkRoot } from './checks.stage';

// Track R Task 56: a rule transform of stage 4b. The inputs of the rule come from the transition's own data (`{column}`,
// `{input}`, `{run}`, `{actor}`, `{calls}`, `{transforms}`), a constant or an expression; the rule runs as of the transition
// date (or the date `asOf` names); its output record is mapped like a function's. The rules are the engine's own evaluation:
// they read every column of the row, like the check rules do.

export const isRuleTransform = (t: Transform): t is RuleTransform => 'rule' in t;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const isCalendarDate = (y: string, m: string, d: string): boolean => {
  const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return dt.getUTCFullYear() === Number(y) && dt.getUTCMonth() === Number(m) - 1 && dt.getUTCDate() === Number(d);
};

/** The date a value stands for: an ISO date as it is, an ISO datetime as the date it falls on in `tz` (no offset: UTC); null when it is not a date. */
function asOfDate(v: unknown, tz: string | null): string | null {
  if (typeof v !== 'string') return null;
  const d = DATE_RE.exec(v);
  if (d) return isCalendarDate(d[1]!, d[2]!, d[3]!) ? v : null;
  const t = DATETIME_RE.exec(v);
  if (!t || !isCalendarDate(t[1]!, t[2]!, t[3]!)) return null;
  const at = new Date(t[4] === undefined ? `${v}Z` : v);
  return Number.isNaN(at.getTime()) ? null : todayIn(tz, at);
}

/** The value at a dotted path (`a.b.0`, an optional leading `$.`); undefined when a segment is missing. */
export function getPath(root: unknown, path: string): unknown {
  let cur = root;
  for (const seg of path.replace(/^\$\.?/, '').split('.').filter((s) => s !== '')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = Array.isArray(cur) ? cur[Number(seg)] : Object.hasOwn(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
  }
  return cur;
}

const fail = (x: RuleTransform, why: string, errors: { code: string; path?: string; rule?: string; limit?: string }[] = []): PlatformError =>
  new PlatformError('rule_error', `Transform "${x.key}": ${why}`.slice(0, 500), { transform: x.key, errors: safeRuleErrors(errors) });

/** The date of the evaluation: the value `asOf` names (a column, an input field or a run variable), else the transition date. */
function evaluationDate(p: PipelineContext, x: RuleTransform, asOf: RuleAsOf | undefined): string {
  const env = p.ruleEnv;
  const today = env?.asOf ?? new Date().toISOString().slice(0, 10);
  if (!asOf) return today;
  const v = 'column' in asOf ? p.rowValues?.[asOf.column] : 'input' in asOf ? getPath(p.input, asOf.input) : getPath(p.run.context, asOf.run);
  // a missing or null source means today; a value that is present but not a date is an error, never a silent fallback to today
  if (v === undefined || v === null) return today;
  const d = asOfDate(v, env?.tz ?? null);
  if (d === null) throw fail(x, 'the asOf value is not a valid date');
  return d;
}

/** One input source's value, or an error for a source this stage cannot read. */
function sourceValue(p: PipelineContext, x: RuleTransform, src: RuleInputSource, ev: { rules: RuleSource; asOf: string }, root: unknown): unknown {
  if ('const' in src) return src.const;
  if ('column' in src && !('link' in src)) return p.rowValues?.[src.column];
  if ('input' in src) return getPath(p.input, src.input);
  if ('run' in src) return getPath(p.run.context, src.run);
  if ('actor' in src) return getPath((root as { actor: unknown }).actor, src.actor);
  if ('calls' in src) return getPath(p.calls, src.calls);
  if ('transforms' in src) return getPath(p.transformOutputs ?? {}, src.transforms);
  if ('expr' in src) {
    const r = evalLegacy(src.expr, root, { dialect: 'forms', rules: ev.rules, asOf: ev.asOf });
    if (r.errors.length > 0) throw fail(x, `an input expression failed (${r.errors[0]!.code})`, r.errors);
    return r.value;
  }
  throw fail(x, 'an input reads a linked row, which a transform cannot do yet');
}

/** The refs a rule transform needs resolved: its rule and the rules its input expressions call. */
function transformRefs(x: RuleTransform): RuleRef[] {
  const exprs = Object.values(x.inputs ?? {}).flatMap((s) => ('expr' in s ? [s.expr] : []));
  return engineRuleRefs([{ rule: [x.rule, {}, ...(typeof x.pin === 'number' ? [{ version: x.pin }] : [])] }, ...exprs]);
}

/** Runs one rule transform: the output record of the rule. A rule that cannot run, errors, or does not return a record is 422 `rule_error` `{transform, errors}`. */
export async function runRuleTransform(p: PipelineContext, x: RuleTransform): Promise<Record<string, unknown>> {
  const env = p.ruleEnv;
  if (!env?.rules) throw fail(x, 'rules are not available');
  const asOf = evaluationDate(p, x, x.asOf);
  const rules = asOf === env.asOf || !env.sourceAt ? env.rules : await env.sourceAt(transformRefs(x), asOf);
  const version = rules.resolve(x.rule, { asOf, ...(typeof x.pin === 'number' ? { version: x.pin } : {}) });
  if (!version) throw fail(x, `no version of rule "${x.rule}" is in force on ${asOf}`);
  if (version.definition.kind === 'code') throw fail(x, `rule "${x.rule}" is a code rule, which a transform cannot call`);
  const root = { ...checkRoot(p), transforms: p.transformOutputs ?? {} };
  const inputs: Record<string, unknown> = {};
  for (const name of Object.keys(version.definition.inputs)) {
    const src = Object.hasOwn(x.inputs ?? {}, name) ? x.inputs[name] : undefined;
    if (!src) continue;
    const v = sourceValue(p, x, src, { rules, asOf }, root);
    if (v !== null && v !== undefined) inputs[name] = v;
  }
  const trace = evaluateRule(version, inputs, { asOf, rules, ...(env.traces ? { trace: true } : {}) });
  if (env.traces) env.traces.push(trace);
  // the code only: the evaluator's message may quote input values
  if (trace.errors.length > 0) throw fail(x, `rule "${x.rule}" failed (${trace.errors[0]!.code})`, trace.errors);
  const out = trace.value;
  if (out === null || typeof out !== 'object' || Array.isArray(out)) throw fail(x, `rule "${x.rule}" must return a record`);
  return out as Record<string, unknown>;
}
