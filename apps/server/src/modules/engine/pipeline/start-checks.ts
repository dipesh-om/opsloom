import { unknownLogicOpsV2 as unknownLogicOps } from '../../../common/logic/legacy';
import type { CellValue, CheckFailure, NamedCheck, PipelineStepResult, Problem } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import type { FunctionsService } from '../../functions/functions.service';
import { buildRoot, type EngineRoot } from '../roots';
import { evaluateCheck, ruleReadsCalls, splitChecks } from './stages/checks.stage';

// Task 12b: start checks on every start path (02 rev 5, X5). The same evaluator as stage 3's `pre` pass (`evaluateCheck`),
// over `{row, run, input, actor}` (a start has no pre-calls, so no `calls`).

/** What a start check reads: the row (every column, the engine's own view), the start input and who starts. */
export interface StartRoot {
  row: Record<string, CellValue> | null;
  input: Record<string, unknown>;
  actor: Actor;
}

/** The run that is about to exist and the seams a function check needs. */
export interface StartCheckDeps {
  functions: Pick<FunctionsService, 'invoke'>;
  workflowKey: string;
  /** The `now` root: the start transaction's instant (`txNow`). */
  now?: string;
  /** The id the run will get, its initial state's key and depth: `run` in the root (`runNo` is 0 until `run_no` is taken). */
  run: { id: string; state: string | null; depth: number; startedBy: string | null; startedByRoles: string[]; parentRunId: string | null; correlationKey?: string | null };
  /** A committed row a function check may bind (`row` binding); absent when the row is created by this very transaction. */
  rowRef?: { tableId: string; rowId: string };
  /** The row this transaction inserted (uncommitted), as the actor sees it: a function check's `row` binding reads it instead of the database. */
  /** The starter sees fewer cells of the row than the function check reads (it always reads as the workflow): the check's own message stands, never the function's. */
  staticMessage?: boolean;
  pendingRow?: { id: string; displayId: string; version: number; values: Record<string, CellValue> };
}

export interface StartCheckResult {
  failures: CheckFailure[];
  warnings: CheckFailure[];
}

/**
 * Evaluates `checks` (pass `pre`) and returns EVERY failure of the set, blocking ones in `failures`, warnings in `warnings`,
 * in check order. Never throws for a failing check: the caller decides (`checks_failed` for an interactive start, a
 * `start_refused` event for an invoker, job or `on_condition` start). A check that cannot run is a blocking failure.
 * Rules read only `root`, and a function check runs on its own connection (so it cannot see this transaction's uncommitted
 * row: `deps.rowRef` is left out for a row this transaction creates, and `deps.pendingRow` carries its values instead).
 */
export async function evaluateStartChecks(ctx: TenantContext, checks: NamedCheck[], root: StartRoot, deps: StartCheckDeps): Promise<StartCheckResult> {
  const failures: CheckFailure[] = [];
  const warnings: CheckFailure[] = [];
  if (checks.length === 0) return { failures, warnings };
  const a = root.actor;
  const engineRoot: EngineRoot = buildRoot({
    row: root.row,
    run: {
      id: deps.run.id,
      runNo: 0,
      workflowKey: deps.workflowKey,
      state: deps.run.state,
      status: 'running',
      context: {},
      depth: deps.run.depth,
      correlationKey: deps.run.correlationKey ?? null,
      startedBy: deps.run.startedBy,
      startedByRoles: deps.run.startedByRoles,
      parentRunId: deps.run.parentRunId,
    },
    input: root.input,
    actor: { id: a.userId, kind: a.kind, roles: a.roles, attributes: a.attributes },
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });
  // only the `pre` pass exists at a start: a check reading `calls.*` is refused at design time (`start_check_calls`), and
  // one that got here anyway (published before that rule) fails CLOSED: it is never evaluated against an empty `calls`
  const post = new Set(splitChecks(checks).post);
  for (const c of checks) {
    if (post.has(c)) {
      failures.push({ key: c.key, message: `Check "${c.label}" could not run: a start has no pre-calls`, severity: 'block' });
      continue;
    }
    const f = await evaluateCheck(c, engineRoot, {
      invoke: (fn) =>
        deps.functions.invoke(ctx, fn, {
          context: 'check',
          // no run exists yet: `function_results.run_id` would reference a run that is not there
          env: {
            ...(deps.rowRef ? { row: deps.rowRef } : deps.pendingRow ? { pendingRow: deps.pendingRow } : {}),
            run: { id: deps.run.id, runNo: 0, state: deps.run.state, status: 'running', context: {} },
            form: root.input,
            calls: {},
            ...(deps.now !== undefined ? { now: deps.now } : {}),
            // a Function's own bound tables are read as the workflow: a legitimate starter may hold no `view` on them
            readAs: 'workflow',
            readAsOwnBindings: true,
          },
          ...(deps.rowRef ? { rowRef: deps.rowRef } : {}),
        }),
    }, undefined, deps.staticMessage === true ? { staticMessage: true } : {});
    if (f === null) continue;
    (f.severity === 'block' ? failures : warnings).push(f);
  }
  return { failures, warnings };
}

const summary = (fs: CheckFailure[]): string => fs.map((f) => `${f.key}: ${f.message}`).join('; ');

/** The `checks` step a start records on its history entry: `passed`, or `warned` with the warnings (blocking failures never get here). */
export function startCheckSteps(checks: NamedCheck[], warnings: CheckFailure[], durationMs: number): PipelineStepResult[] {
  if (checks.length === 0) return [];
  return [warnings.length > 0 ? { stage: 'checks', status: 'warned', message: summary(warnings), durationMs } : { stage: 'checks', status: 'passed', durationMs }];
}

/** `422 checks_failed {failures}`. */
export const checksFailed = (failures: CheckFailure[]): PlatformError => new PlatformError('checks_failed', failures[0].message, { failures });

/**
 * Design-time problems of a set of start checks (binding or version): `check_shape` (exactly one of rule / function),
 * `unknown_logic_op` and `start_check_calls` (a start has no pre-calls, so `calls.*` would always be empty). `base` is the
 * path prefix (`startChecks`, `binding.startChecks`).
 */
export function startCheckProblems(checks: NamedCheck[], base: string): Problem[] {
  const out: Problem[] = [];
  const seen = new Set<string>();
  for (const c of checks) {
    const path = `${base}.${c.key}`;
    if (seen.has(c.key)) out.push({ level: 'error', code: 'check_shape', message: `Check key '${c.key}' is used twice`, path });
    seen.add(c.key);
    if ((c.rule === undefined) === (c.function === undefined)) out.push({ level: 'error', code: 'check_shape', message: `Check '${c.key}' needs exactly one of rule or function`, path });
    if (c.rule !== undefined && c.rule !== null) {
      const ops = unknownLogicOps(c.rule);
      if (ops.length > 0) out.push({ level: 'error', code: 'unknown_logic_op', message: `Unknown JSONLogic operator${ops.length > 1 ? 's' : ''}: ${ops.join(', ')}`, path });
    }
    const readsCalls = c.rule !== undefined ? ruleReadsCalls(c.rule) : (c.function?.bindings ?? []).some((b) => b.kind === 'calls');
    if (readsCalls) out.push({ level: 'error', code: 'start_check_calls', message: `Start check '${c.key}' reads calls.*, but a start has no pre-calls`, path });
  }
  return out;
}
