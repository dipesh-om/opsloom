// Calls between rules (spec §5.7): the `rule` operator, and the static call graph publish checks.
import type { LogicLimit, Problem, RuleDefinition } from '@wb/types';
import { LOGIC_LIMITS } from '@wb/types';
import { POISON, type Call, type OpImpl } from '../eval/values.ts';
import { runRuleRaw, type RuleSource } from './evaluate-rule.ts';
import { expressionsOf } from './expression.ts';

const has = Object.prototype.hasOwnProperty;
const pointer = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * `{"rule": [key, {input: expr}, {version?}]}`. The input expressions run in the caller's mode; the callee runs in strict
 * mode as of the same date, spending the caller's operation budget and trace volume. A failing call is empty in legacy
 * mode (the errors are still reported) and fails the caller in strict mode.
 */
export const ruleOp: OpImpl = (k: Call) => {
  const c = k.c;
  const env = c.callEnv;
  const strict = c.mode === 'strict';
  const refuse = (code: Parameters<typeof c.fail>[0], message: string, path = k.path, limit?: LogicLimit) => {
    c.fail(code, message, path, limit);
    return strict ? POISON : null;
  };
  const key = k.args[0];
  if (typeof key !== 'string') return refuse('invalid_argument', 'rule needs the key of a rule, written as a text.', k.sub(0));
  const pin = k.args[2];
  let version: number | undefined;
  if (pin !== undefined && pin !== null) {
    const v = typeof pin === 'object' && !Array.isArray(pin) ? (pin as Record<string, unknown>).version : undefined;
    if (v !== undefined && !(typeof v === 'number' && Number.isInteger(v) && v >= 1)) return refuse('invalid_argument', 'The version of a rule call must be a whole number.', k.sub(2));
    version = v as number | undefined;
  }
  if (env.depth + 1 > env.limits.callDepth) return refuse('call_depth', `Rules call each other more than ${env.limits.callDepth} deep (callDepth).`, k.path, 'callDepth');
  if (env.stack.includes(key)) return refuse('call_loop', `Rule "${key}" calls itself (through ${[...env.stack, key].join(' → ')}).`);
  const src: RuleSource | undefined = env.rules;
  if (src === undefined) return refuse('unknown_rule', `Rule "${key}" is unknown.`);
  // Without an evaluation date a source is asked for the version "in force on ''": a dated source finds none
  // (not_in_force) and a source that ignores dates (a test double) answers. Never a clock (spec §3).
  const asOf = c.asOf ?? '';
  let callee;
  try {
    callee = src.resolve(key, version === undefined ? { asOf } : { asOf, version });
  } catch {
    callee = null;
  }
  if (!callee) {
    if (src.exists?.(key)) return refuse('not_in_force', `Rule "${key}" has no version in force on ${asOf}${version === undefined ? '' : ` (version ${version})`}.`);
    return refuse('unknown_rule', `Rule "${key}" is unknown.`);
  }
  const def = callee.definition;
  if (def.kind === 'code') return refuse('code_rule_call', `Rule "${key}" is a code rule; an expression cannot call it.`);
  // The inputs, evaluated here in the caller's mode.
  const bound = k.args[1];
  const input: Record<string, unknown> = Object.create(null);
  let failed = false;
  if (bound !== null && bound !== undefined) {
    if (typeof bound !== 'object' || Array.isArray(bound)) return refuse('invalid_argument', 'The inputs of a rule call must be a record of expressions.', k.sub(1));
    for (const name of Object.keys(bound)) {
      const v = c.ev((bound as Record<string, unknown>)[name], k.data, `${k.sub(1)}/${pointer(name)}`, k.scoped);
      if (v === POISON) {
        failed = true;
        continue;
      }
      if (!has.call(def.inputs, name)) {
        if (strict) {
          c.fail('invalid_argument', `Rule "${key}" has no input "${name}".`, `${k.sub(1)}/${pointer(name)}`);
          failed = true;
        }
        continue;
      }
      input[name] = v;
    }
  }
  if (failed) return strict ? POISON : null;
  c.built(input, k.sub(1));
  k.charge(input);
  const depth = env.depth + 1;
  const { trace, raw } = runRuleRaw(callee, input, {
    asOf: c.asOf,
    rules: src,
    trace: env.trace,
    limits: env.limits,
    callDepth: depth,
    callStack: env.stack,
    shared: env.shared,
  });
  if (env.trace && env.recorder?.admit(env.shared.weigh(trace.input) + env.shared.weigh(trace.value))) {
    env.calls.push(trace);
    // The version the call ran (spec §4.6), also in the flat node list that the explain view and Try read.
    if (env.recorder.admit(0)) {
      const used = callee.versionNo;
      env.recorder.nodes.push({ path: k.path, op: 'rule_version', text: `${key} version ${used ?? 'unversioned'}`, value: used });
    }
  }
  if (raw === POISON) {
    for (const e of trace.errors) {
      // The budget is the caller's too: a callee that spent it ends the whole evaluation.
      if (e.limit === 'ops') c.stop('ops', e.message, k.path);
      c.fail(e.code, `In rule "${key}": ${e.message}`, k.path, e.limit, e.rule ?? key);
    }
    if (trace.errors.length === 0) c.fail('invalid_argument', `Rule "${key}" failed.`, k.path, undefined, key);
    return strict ? POISON : null;
  }
  k.charge(raw);
  return raw;
};

// ---- the static call graph ---------------------------------------------------------------------------------------

/** The rules an expression calls: `{key, version?, path}`, for every `rule` call whose key is written in the rule. */
export function callsIn(expr: unknown, base: string): { key: string; version?: number; path: string }[] {
  const out: { key: string; version?: number; path: string }[] = [];
  const stack: [unknown, string][] = [[expr, base]];
  while (stack.length > 0) {
    const [v, path] = stack.pop()!;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push([v[i], `${path}/${i}`]);
      continue;
    }
    if (v === null || typeof v !== 'object') continue;
    const keys = Object.keys(v);
    if (keys.length !== 1) continue;
    const op = keys[0];
    const raw = (v as Record<string, unknown>)[op];
    if (op === 'var') continue; // its default is data
    const args = Array.isArray(raw) ? raw : [raw];
    const seg = `${path}/${pointer(op)}`;
    if (op === 'rule') {
      const pin = args[2] as { version?: unknown } | undefined;
      if (typeof args[0] === 'string') {
        out.push({ key: args[0], ...(pin && typeof pin.version === 'number' ? { version: pin.version } : {}), path: seg });
      }
      const bound = args[1];
      if (bound !== null && typeof bound === 'object' && !Array.isArray(bound)) {
        for (const name of Object.keys(bound)) stack.push([(bound as Record<string, unknown>)[name], `${seg}/1/${pointer(name)}`]);
      }
      continue;
    }
    for (let i = args.length - 1; i >= 0; i--) stack.push([args[i], Array.isArray(raw) ? `${seg}/${i}` : seg]);
  }
  return out;
}

const callsOf = (def: RuleDefinition) => expressionsOf(def).flatMap((e) => callsIn(e.expr, e.path));

/**
 * Every `rule` call written in a definition, with the JSON pointer of its place: `{key, version?, path}` (a code rule
 * has none). For usages and the callers' check; a call whose key is not a written text is not listed.
 */
export function collectRuleCalls(def: Pick<RuleDefinition, 'kind' | 'body'>): { key: string; version?: number; path: string }[] {
  return def.kind === 'code' ? [] : expressionsOf(def).flatMap((e) => callsIn(e.expr, e.path));
}

/**
 * `call_loop`, `call_depth`, `code_rule_call` and unknown callees, found by walking the rules `src` can resolve from
 * `def` (`key`: the rule being checked, so a path back to it is a loop). A callee that is not in `src` is `unknown_rule`.
 */
export function callGraphProblems(def: RuleDefinition, src: RuleSource, key: string | undefined, asOf: string): Problem[] {
  const problems: Problem[] = [];
  // "key@version" → the deepest call depth it was walked from. A rule reached again on a deeper path is walked again (its
  // callees are deeper too), so `call_depth` is not missed; each rule is walked at most `callDepth` times.
  const seen = new Map<string, number>();
  const reported = new Set<string>();
  const report = (p: Problem) => {
    const id = `${p.code}|${p.path ?? ''}|${p.message}`;
    if (!reported.has(id)) {
      reported.add(id);
      problems.push(p);
    }
  };
  // Iterative depth-first walk: a hostile chain of rules cannot overflow the stack.
  type Frame = { id: string; calls: ReturnType<typeof callsOf>; next: number; def: RuleDefinition };
  const top = def.kind === 'code' ? [] : callsOf(def);
  const frames: Frame[] = [{ id: key ?? '', calls: top, next: 0, def }];
  const onPath: string[] = key === undefined ? [] : [key];
  while (frames.length > 0) {
    const f = frames[frames.length - 1];
    if (f.next >= f.calls.length) {
      frames.pop();
      onPath.pop();
      continue;
    }
    const call = f.calls[f.next++];
    const atTop = frames.length === 1;
    const where = atTop ? call.path : undefined;
    if (onPath.includes(call.key)) {
      report({ level: 'error', code: 'call_loop', message: `Rules call each other in a loop: ${[...onPath.slice(onPath.indexOf(call.key)), call.key].join(' → ')}.`, ...(where !== undefined ? { path: where } : {}) });
      continue;
    }
    let callee;
    try {
      callee = src.resolve(call.key, call.version === undefined ? { asOf } : { asOf, version: call.version });
    } catch {
      callee = null;
    }
    if (!callee) {
      if (atTop) {
        const code = src.exists?.(call.key) ? 'not_in_force' : 'unknown_rule';
        report({ level: 'error', code, message: code === 'unknown_rule' ? `Rule "${call.key}" is unknown.` : `Rule "${call.key}" has no version in force on ${asOf}.`, path: call.path });
      }
      continue;
    }
    if (callee.definition.kind === 'code') {
      if (atTop) report({ level: 'error', code: 'code_rule_call', message: `Rule "${call.key}" is a code rule; an expression cannot call it.`, path: call.path });
      continue;
    }
    if (frames.length > LOGIC_LIMITS.callDepth) {
      report({ level: 'error', code: 'call_depth', message: `Rules call each other more than ${LOGIC_LIMITS.callDepth} deep.`, ...(where !== undefined ? { path: where } : {}) });
      continue;
    }
    const id = `${call.key}@${callee.versionNo ?? call.version ?? ''}`;
    const depth = frames.length;
    if ((seen.get(id) ?? 0) >= depth) continue;
    seen.set(id, depth);
    onPath.push(call.key);
    frames.push({ id, calls: callsOf(callee.definition), next: 0, def: callee.definition });
  }
  return problems;
}
