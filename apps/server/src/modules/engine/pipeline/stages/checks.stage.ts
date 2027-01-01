import { truthy } from '@wb/forms/logic';
import type { CellValue, CheckFailure, FunctionRef, NamedCheck, RunFunctionResult, RunStatus } from '@wb/types';
import { z } from 'zod';
import { PlatformError } from '../../../../common/errors';
import { evalLegacy } from '../../../../common/logic/legacy';
import type { BindingEnv } from '../../../functions/binding-resolver';
import type { EngineRuleEnv } from '../../rule-support';
import { buildRoot, type EngineRoot, type RunView } from '../../roots';
import type { PipelineContext } from '../pipeline-context';

/** A function check's own `message` is shown to users and stored in steps: capped here (the type is shared, so the cap lives in the stage). */
const MESSAGE_CAP = 500;
const FunctionCheckOutputSchema = z.object({ ok: z.boolean(), message: z.string().optional(), severity: z.enum(['block', 'warn']).optional() });

/** True when a JSON-logic rule reads `calls.*` (`{var: 'calls.x'}` or `{var: ['calls.x', default]}`), anywhere in the tree. */
export function ruleReadsCalls(rule: unknown): boolean {
  if (Array.isArray(rule)) return rule.some(ruleReadsCalls);
  if (rule === null || typeof rule !== 'object') return false;
  for (const [op, arg] of Object.entries(rule as Record<string, unknown>)) {
    if (op === 'var') {
      const path = Array.isArray(arg) ? arg[0] : arg;
      if (typeof path === 'string' && (path === 'calls' || path.startsWith('calls.'))) return true;
    }
    if (ruleReadsCalls(arg)) return true;
  }
  return false;
}

/**
 * Checks that read `calls.` (a rule variable, or a function with a `calls` binding) can only run once the pre-calls of
 * stage 4 have filled `calls`: they form the `post` pass (right after stage 4, before 4b); the rest are `pre`. Each pass
 * keeps the transition's check order.
 */
export function splitChecks(checks: NamedCheck[]): { pre: NamedCheck[]; post: NamedCheck[] } {
  const pre: NamedCheck[] = [];
  const post: NamedCheck[] = [];
  for (const c of checks) {
    const needsCalls = c.rule !== undefined ? ruleReadsCalls(c.rule) : (c.function?.bindings ?? []).some((b) => b.kind === 'calls');
    (needsCalls ? post : pre).push(c);
  }
  return { pre, post };
}

function runViewOf(p: PipelineContext): RunView {
  const r = p.run;
  return {
    id: r.id,
    runNo: Number(r.run_no),
    workflowKey: p.version?.workflow?.key ?? '',
    state: p.fromStateKey ?? null,
    status: r.status as RunStatus,
    context: (r.context ?? {}) as Record<string, unknown>,
    depth: r.depth,
    correlationKey: r.correlation_key,
    startedBy: r.started_by,
    startedByRoles: r.started_by_roles,
    parentRunId: r.parent_run_id,
  };
}

/** The document a check rule sees (`{row, run, input, actor, calls}`); `row` holds every column: the rules are the engine's own evaluation. */
export function checkRoot(p: PipelineContext): EngineRoot {
  const a = p.ctx.actor;
  return buildRoot({
    row: p.rowValues as Record<string, CellValue> | null,
    run: runViewOf(p),
    input: p.input,
    actor: { id: a.userId, kind: a.kind, roles: a.roles, attributes: a.attributes },
    calls: p.calls,
    ...(p.now !== undefined ? { now: p.now } : {}),
  });
}

/** The `BindingEnv` a function of stage 3 (check) or 4b (transform) resolves its bindings against: the row by reference, the run, the input as `form`, `calls`, and the read identity. */
export function functionEnv(p: PipelineContext, run: RunView = runViewOf(p), liftOwnBindings = false): BindingEnv {
  return {
    ...(p.table && p.run.row_id ? { row: { tableId: p.table.table.id, rowId: p.run.row_id } } : {}),
    run: { id: run.id, runNo: run.runNo, state: run.state, status: run.status, context: run.context },
    form: p.input,
    calls: p.calls,
    ...(p.now !== undefined ? { now: p.now } : {}),
    readAs: p.transition.read_as === 'workflow' ? 'workflow' : 'actor',
    ...(p.table && p.transition.read_as === 'workflow' ? { readAsTables: [p.table.table.id] } : {}),
    // CHECKS only (`liftOwnBindings`): under read_as: workflow they read the tables their Function's own lookup/query/schema bindings name
    // as the workflow (publish gates these with manage and audits workflow.read_as), so a guard over related rows is not cut by the
    // actor's scope. A check returns pass/fail and a message; transforms write what they read into the row / run.context, so theirs stay actor-read.
    ...(liftOwnBindings && p.transition.read_as === 'workflow' ? { readAsOwnBindings: true } : {}),
  };
}

/** The failures that are a check that could not be evaluated (as opposed to a check that answered false), by identity: nothing about it travels in the failure's own fields. */
const notEvaluated = new WeakSet<object>();
export const isCouldNotRun = (f: CheckFailure): boolean => notEvaluated.has(f);
const couldNotRun = (c: NamedCheck, why: string): CheckFailure => {
  const f: CheckFailure = { key: c.key, message: `Check "${c.label}" could not run: ${why}`, severity: 'block' };
  notEvaluated.add(f);
  return f;
};

/** How a function check is run: stage 3 binds the pipeline's context, a start (Task 12b) its own (no run exists yet). */
export interface CheckInvoker {
  invoke(ref: FunctionRef): Promise<RunFunctionResult>;
}

/**
 * (Review S6) Cheap pre-filter for the automatic loop guard: true when a RULE check of the `pre` pass with severity `block`
 * fails (or cannot be evaluated) over `root`, which means stage 3 would refuse the transition. Function checks, pre-calls and
 * input are NOT evaluated here (they cost calls), so `false` only means "not decided".
 */
export function ruleCheckBlocks(checks: NamedCheck[], root: EngineRoot, env?: EngineRuleEnv): boolean {
  for (const c of splitChecks(checks).pre) {
    if (c.rule === undefined || c.severity !== 'block') continue;
    try {
      if (ruleFailure(c, root, env) !== null) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Runs a rule check: null when it passes, else why not. An evaluation error (a missing rule, a bad input, a limit) fails the
 * check closed with the error code (the message may quote values).
 */
function ruleFailure(c: NamedCheck, root: EngineRoot, env?: EngineRuleEnv): { error: string | null } | null {
  if (c.rule === null) return null; // a null rule passes, as `passes` always said
  const r = evalLegacy(c.rule, root, { dialect: 'forms', ...(env?.rules ? { rules: env.rules } : {}), ...(env?.asOf ? { asOf: env.asOf } : {}), ...(env?.traces ? { trace: true } : {}) });
  if (r.calls && env?.traces) env.traces.push(...r.calls);
  // the code only: the evaluator's message may quote input values
  if (r.errors.length > 0) return { error: `the rule call failed (${r.errors[0]!.code})` };
  return truthy(r.value) ? null : { error: null };
}

/** One check: null when it passes, else the failure (blocking or warning). A check that cannot run is a blocking failure. */
export async function evaluateCheck(c: NamedCheck, root: EngineRoot, invoker: CheckInvoker, env?: EngineRuleEnv, opts: { staticMessage?: boolean } = {}): Promise<CheckFailure | null> {
  if (c.rule !== undefined) {
    try {
      const f = ruleFailure(c, root, env);
      if (f === null) return null;
      return f.error !== null ? couldNotRun(c, f.error) : { key: c.key, message: c.message, severity: c.severity };
    } catch (err) {
      return couldNotRun(c, err instanceof Error ? err.message : String(err));
    }
  }
  const fn = c.function;
  if (!fn) return couldNotRun(c, 'it has neither a rule nor a function');
  let res;
  try {
    res = await invoker.invoke(fn);
  } catch (err) {
    // a hidden-column binding error would name the column: the caller may not see it
    if (err instanceof PlatformError) return couldNotRun(c, err.code === 'hidden_column' || opts.staticMessage ? 'a bound column is not available' : err.message);
    throw err;
  }
  // a function that read the whole row (read_as: workflow) for a caller who may not see all of it answers with the check's own message: whatever it wrote could quote a value the caller may not see
  if (!res.ok) return couldNotRun(c, opts.staticMessage ? 'the function failed' : (res.error?.message ?? 'the function failed'));
  const out = FunctionCheckOutputSchema.safeParse(res.output);
  if (!out.success) return couldNotRun(c, 'it must return {ok: boolean, message?: string, severity?: "block" | "warn"}');
  if (out.data.ok) return null;
  return { key: c.key, message: (opts.staticMessage ? c.message : (out.data.message ?? c.message)).slice(0, MESSAGE_CAP), severity: out.data.severity ?? c.severity };
}

/**
 * Whether a function check of this transition read cells the caller may not see: `read_as: workflow` lifts the caller's column access and state locks for the
 * function (`functionEnv`), and `p.row` is the row as the caller may see it, `p.rowValues` every column. Same value in both views: nothing hidden.
 */
export function readsPastCaller(p: Pick<PipelineContext, 'transition' | 'row' | 'rowValues'> & { trigger?: string }): boolean {
  if (p.transition.read_as !== 'workflow') return false;
  // a transition FIRED by an effect has no caller's view of the row (`row: null`, run as the engine) and its failure is rethrown into the parent commit, to whoever triggered the parent: always the check's own message
  if (p.trigger === 'effect') return true;
  if (p.row === null || p.rowValues === null) return false;
  return seesLess(p.row.values as Record<string, unknown>, p.rowValues);
}

/** The caller's view of a row (`shown`) misses a column of the full row (`full`), or shows it differently (masked). */
export function seesLess(shown: Record<string, unknown>, full: Record<string, unknown>): boolean {
  return Object.keys(full).some((k) => !(k in shown) || JSON.stringify(shown[k]) !== JSON.stringify(full[k]));
}

/** `readsPastCaller`, or a `read_as: workflow` function check that binds another table the caller does not manage (its message could quote that table's hidden cell). */
async function readsPastOrUnmanaged(p: PipelineContext, c: NamedCheck): Promise<boolean> {
  if (readsPastCaller(p)) return true;
  if (p.transition.read_as !== 'workflow' || !c.function || !p.services.readsUnmanagedTable) return false;
  return p.services.readsUnmanagedTable(p.ctx, [c], p.table?.table.id ?? null);
}

async function evaluate(p: PipelineContext, c: NamedCheck, root: EngineRoot): Promise<CheckFailure | null> {
  return evaluateCheck(c, root, {
    invoke: (fn) =>
      p.services.functions.invoke(p.ctx, fn, {
        context: 'check',
        env: functionEnv(p, root.run, true),
        runId: p.run.id,
        // a dry run leaves no `function_results` audit row (it writes nothing)
        ...(p.request.dryRun === true ? { audit: false } : {}),
        ...(p.table && p.run.row_id ? { rowRef: { tableId: p.table.table.id, rowId: p.run.row_id } } : {}),
      }),
  }, p.ruleEnv, (await readsPastOrUnmanaged(p, c)) ? { staticMessage: true } : {});
}

/**
 * Stage 3 (`pre`) and its second pass (`post`, after the pre-calls). Records one `checks` step per pass. Blocking
 * failures of the pass, all of them in check order → `422 checks_failed` `{failures}`. Warnings collect in `p.warnings`;
 * after the `post` pass they need `confirmWarnings` from an interactive trigger (`422 warnings_unconfirmed`
 * `{warnings}`), other triggers count them as confirmed.
 */
export async function checksStage(p: PipelineContext, pass: 'pre' | 'post'): Promise<void> {
  const t0 = Date.now();
  const { pre, post } = splitChecks(((p.transition.checks ?? []) as NamedCheck[]));
  const root = checkRoot(p);
  const failures: CheckFailure[] = [];
  const warnings: CheckFailure[] = [];
  for (const c of pass === 'pre' ? pre : post) {
    const f = await evaluate(p, c, root);
    if (f === null) continue;
    (f.severity === 'block' ? failures : warnings).push(f);
  }
  p.warnings.push(...warnings);
  const summary = (fs: CheckFailure[]): string => fs.map((f) => `${f.key}: ${f.message}`).join('; ');

  let forcedPast = '';
  if (failures.length > 0 && p.handFire?.forced) {
    // a forced hand-fire (publish right on the workflow + written reason) gets past failing checks, function checks included; they are recorded
    // as bypassed (run_history step and audit entry). Warnings behave as usual.
    for (const f of failures) p.handFire.bypassed.push({ stage: 'checks', key: f.key, message: f.message });
    forcedPast = `forced past: ${summary(failures)}`;
    failures.length = 0;
  } else if (failures.length > 0) {
    p.steps.push({ stage: 'checks', status: 'failed', message: summary(failures), durationMs: Date.now() - t0 });
    throw new PlatformError('checks_failed', failures[0].message, { failures });
  }
  if (pass === 'post' && p.warnings.length > 0 && p.interactive && p.request.confirmWarnings !== true) {
    // this pass's own warnings, like the step of every pass: the checklist counts one item per warned step, so a step that listed the
    // earlier pass's warnings again showed one warning twice ('2 warnings to review')
    p.steps.push(warnings.length > 0 ? { stage: 'checks', status: 'warned', message: summary(warnings), durationMs: Date.now() - t0 } : { stage: 'checks', status: 'passed', durationMs: Date.now() - t0 });
    throw new PlatformError('warnings_unconfirmed', 'Confirm the warnings to continue', { warnings: p.warnings });
  }
  const message = [forcedPast, warnings.length > 0 ? summary(warnings) : ''].filter((m) => m !== '').join('; ');
  p.steps.push(
    message !== ''
      ? { stage: 'checks', status: 'warned', message, durationMs: Date.now() - t0 }
      : { stage: 'checks', status: 'passed', durationMs: Date.now() - t0 },
  );
}
