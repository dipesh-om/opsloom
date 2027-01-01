import type { NamedCheck, PipelineStepResult, PreCall, Transform, TransitionRequest } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import { evalHubScope, evalScope, scopeActor, scopeRefs, type ScopeRoot } from '../../access/scope';
import type { GraphSnapshot } from '../graph.repo';
import type { EngineRuleEnv } from '../rule-support';
import { assertTime, type PipelineContext, type PipelineServices } from './pipeline-context';
import type { RunRow, TransitionRow } from './run-move';
import { checksStage, isCouldNotRun, ruleReadsCalls } from './stages/checks.stage';
import { inputStage, splitInput } from './stages/input.stage';
import { isRuleTransform } from './stages/rule-transform';
import { transformsStage } from './stages/transforms.stage';

/**
 * SP2-02 slice 3: stages 1-4b of one transition over a SAVED sample (a row snapshot, an input, an actor, recorded pre-call
 * answers), with no run, no row, no write and no call out. Called by `SampleRunService`, which decides who may run which sample.
 *
 * What it keeps from the pipeline: the rule checks (both passes), the input schema, the rule transforms: the real stage code,
 * over a synthetic context. What it does differently, on purpose:
 * - **The saved actor is data.** Its roles and attributes feed stage 1 (the transition's roles and access condition) and the
 *   `actor` root of the rules, nothing else. The context's services are stubs that throw: the actor reaches no
 *   `AccessService`, no function, no form, no connector, so it can grant nothing real.
 * - **Pre-calls never run.** `calls.<key>` comes from the sample's `recordedCalls`; a pre-call with no recording is `skipped`.
 * - **No function check or transform, no pinned form, no assignee or four-eyes check** (they need a live run, a function or a
 *   form definition read): they are listed in `keys` as `skipped:<key>` and the stage still reports what it did run.
 * - **The input is its own namespace** (`input.*`): it never overlays the row snapshot, so a key cannot shadow a column.
 * - **Result = statuses and keys.** Never a step message: those can quote values derived from the snapshot.
 */
export type SampleStatus = 'passed' | 'failed' | 'warned' | 'skipped';
export interface SampleStageOutcome {
  stage: PipelineStepResult['stage'];
  actual: SampleStatus;
  keys: string[];
}
export interface SampleEvaluation {
  stages: SampleStageOutcome[];
  /** The transition would commit: no stage failed. */
  committed: boolean;
  /**
   * What the rule transforms would write (`columns`: by column key; `context`: the run variables), after the transforms stage. Held in memory for the caller
   * (the config plan's replay compares it with what a past move wrote); it carries record values, so a caller never puts it in a result, a log or an error.
   */
  values: { columns: Record<string, unknown>; context: Record<string, unknown> };
  /**
   * The stages that failed because they could not be EVALUATED (a rule that errors, a transform that throws, the time limit, an internal fault), by code:
   * not a check that answered false, a role that was missing or an input that did not validate (those are what the graph decides, and stay in `stages`).
   */
  errors: { stage: PipelineStepResult['stage']; code: string }[];
}
export interface SampleEvalInput {
  workspaceId: string;
  version: GraphSnapshot;
  transition: TransitionRow;
  rowSnapshot: Record<string, unknown> | null;
  input: Record<string, unknown>;
  actor: { id?: string; roles: string[]; attributes: Record<string, unknown> };
  recordedCalls: Record<string, unknown>;
  ruleEnv?: EngineRuleEnv;
}

const BUDGET_MS = 5_000;
const STAGES: PipelineStepResult['stage'][] = ['access', 'input', 'checks', 'pre_calls', 'transforms', 'commit', 'post_actions', 'timers'];

const unavailable = (what: string) => (): never => {
  throw new PlatformError('internal', `${what} is not available when a sample runs`);
};
/** Every service the stages could call to read or write something real. */
export const NO_SERVICES = {
  forms: { validateSubmission: unavailable('forms') },
  functions: { invoke: unavailable('functions') },
  access: { transitionAccess: unavailable('access') },
  integrations: { execute: unavailable('integrations') },
  callLedger: { operation: unavailable('the call ledger'), findReusable: unavailable('the call ledger') },
} as unknown as PipelineServices;

const isFunctionCheck = (c: NamedCheck): boolean => c.rule === undefined;

/** The worst status of the steps a stage recorded: failed > warned > passed > skipped. */
function worst(statuses: SampleStatus[]): SampleStatus {
  for (const s of ['failed', 'warned', 'passed'] as const) if (statuses.includes(s)) return s;
  return 'skipped';
}

function codeOf(err: unknown): string {
  return err instanceof PlatformError ? err.code : 'internal';
}

/** The code of a failure that is the evaluation's own (never a verdict of the graph), else undefined. */
function evaluationError(err: unknown): string | undefined {
  if (!(err instanceof PlatformError)) return 'internal';
  if (err.code === 'rule_error' || err.code === 'function_error' || err.code === 'pipeline_timeout' || err.code === 'internal') return err.code;
  if (err.code === 'checks_failed') {
    const failures = ((err.details as { failures?: unknown[] } | undefined)?.failures ?? []).filter((f): f is Parameters<typeof isCouldNotRun>[0] => f !== null && typeof f === 'object');
    if (failures.some(isCouldNotRun)) return 'check_error';
  }
  return undefined;
}

function failedKeys(err: unknown): string[] {
  const d = err instanceof PlatformError ? (err.details as { failures?: { key?: unknown }[] } | undefined) : undefined;
  const keys = (d?.failures ?? []).map((f) => f.key).filter((k): k is string => typeof k === 'string');
  return keys.length > 0 ? keys : [codeOf(err)];
}

export async function evaluateSample(i: SampleEvalInput): Promise<SampleEvaluation> {
  const t = i.transition;
  const out = new Map<PipelineStepResult['stage'], { statuses: SampleStatus[]; keys: string[] }>();
  const note = (stage: PipelineStepResult['stage'], status: SampleStatus, keys: string[] = []): void => {
    const e = out.get(stage) ?? { statuses: [], keys: [] };
    e.statuses.push(status);
    e.keys.push(...keys);
    out.set(stage, e);
  };

  const actor = { kind: 'user', userId: i.actor.id ?? null, roles: [...i.actor.roles], attributes: { ...i.actor.attributes } } as unknown as Actor;
  const ctx: TenantContext = { workspaceId: i.workspaceId, requestId: 'sample-run', actor };
  const dto = i.version.transitions.find((x) => x.key === t.key);
  const functionChecks = ((t.checks ?? []) as NamedCheck[]).filter(isFunctionCheck);
  const functionTransforms = ((t.transforms ?? []) as Transform[]).filter((x) => !isRuleTransform(x));
  const preCalls = (t.pre_calls ?? []) as PreCall[];
  const startedAt = Date.now();
  const p: PipelineContext = {
    ctx,
    run: { id: '00000000-0000-4000-8000-000000000000', workflow_id: i.version.workflow.id, run_no: 0, status: 'running', context: {}, depth: 0, correlation_key: null, started_by: null, started_by_roles: [], parent_run_id: null } as unknown as RunRow,
    version: i.version,
    // only what the sample can evaluate: rule checks and rule transforms; the pre-calls are replayed below
    transition: { ...t, checks: ((t.checks ?? []) as NamedCheck[]).filter((c) => !isFunctionCheck(c)), transforms: ((t.transforms ?? []) as Transform[]).filter(isRuleTransform), pre_calls: [] } as TransitionRow,
    row: null,
    rowValues: i.rowSnapshot,
    table: null,
    trigger: 'user',
    request: { input: i.input, dryRun: true } as TransitionRequest,
    interactive: false,
    seen: { rowVersion: null, lockVersion: 0 },
    input: i.input,
    values: { columns: {}, context: {} },
    calls: {},
    steps: [],
    warnings: [],
    fromStateKey: dto?.fromStateKey ?? '',
    toStateKey: dto?.toStateKey ?? '',
    services: NO_SERVICES,
    startedAt,
    deadlineAt: startedAt + BUDGET_MS,
    ...(i.ruleEnv ? { ruleEnv: i.ruleEnv } : {}),
  };

  const errors: SampleEvaluation['errors'] = [];
  let stopped = false;
  const guarded = async (stage: PipelineStepResult['stage'], run: () => Promise<void>): Promise<void> => {
    if (stopped) {
      note(stage, 'skipped');
      return;
    }
    try {
      assertTime(p, stage);
      await run();
    } catch (err) {
      note(stage, 'failed', failedKeys(err));
      const code = evaluationError(err);
      if (code !== undefined) errors.push({ stage, code });
      stopped = true;
    }
  };

  const skippedAccess: string[] = [];
  // stage 1: the transition's roles and access condition over the saved actor and the snapshot (owner passes both, as in the pipeline)
  await guarded('access', async () => {
    if (!actor.roles.includes('owner')) {
      if (!t.allowed_roles.some((r) => actor.roles.includes(r))) throw new PlatformError('transition_role', 'role');
      const root = { row: { id: '', created_by: null, assignees: [], _status: {}, ...(i.rowSnapshot ?? {}) }, run: {}, input: {}, actor: scopeActor(actor) } as unknown as ScopeRoot;
      const refs = scopeRefs((t.condition as never) ?? null);
      // a derived list (actor.reports / actor.team) needs a real member: a sample has none, so that condition is not evaluated
      if (refs.actorReports.length > 0 || refs.actorTeam.length > 0) skippedAccess.push('skipped:derived_list');
      else if (!evalScope((t.condition as never) ?? null, root)) throw new PlatformError('transition_condition', 'condition');
    }
    // SP-CB-06: the hub scope binds owner too (the sample's actor holds whatever the sample says it holds)
    {
      const hub = (t.hub_scope as never) ?? null;
      const root = { row: { id: '', created_by: null, assignees: [], _status: {}, ...(i.rowSnapshot ?? {}) }, run: {}, input: {}, actor: scopeActor(actor) } as unknown as ScopeRoot;
      const refs = scopeRefs(hub);
      if (hub !== null && (refs.actorReports.length > 0 || refs.actorTeam.length > 0)) skippedAccess.push('skipped:derived_list');
      else if (!evalHubScope(hub, root)) throw new PlatformError('transition_hub_scope', 'hub_scope');
    }
    // assignee and four-eyes need a live run and row: never reported as passed without saying so
    if (t.require_assignee) skippedAccess.push('skipped:require_assignee');
    if (t.four_eyes) skippedAccess.push('skipped:four_eyes');
    note('access', 'passed', skippedAccess);
  });

  // stage 2: the transition's input schema; a pinned form is not read
  await guarded('input', async () => {
    if (t.form_version_id) {
      p.values = splitInput(p, i.input);
      note('input', 'skipped', ['skipped:form']);
      return;
    }
    await inputStage(p);
    note('input', 'passed');
  });

  const ruleChecks = ((t.checks ?? []) as NamedCheck[]).filter((c) => !isFunctionCheck(c));
  await guarded('checks', async () => {
    await checksStage(p, 'pre');
    note('checks', ruleChecks.some((c) => !ruleReadsCalls(c.rule)) ? 'passed' : 'skipped');
  });

  let missingRecording = false;
  await guarded('pre_calls', async () => {
    if (preCalls.length === 0) {
      note('pre_calls', 'skipped');
      return;
    }
    for (const pre of preCalls) {
      if (Object.hasOwn(i.recordedCalls, pre.key)) {
        Object.defineProperty(p.calls, pre.key, { value: i.recordedCalls[pre.key], enumerable: true, writable: true, configurable: true });
        note('pre_calls', 'passed', [pre.key]);
      } else {
        missingRecording = true;
        note('pre_calls', 'skipped', [`skipped:${pre.key}`]);
      }
    }
  });

  await guarded('checks', async () => {
    // the post pass reads `calls.*`: with a recording missing it would judge an empty answer, so those checks are not evaluated
    const readsCalls = ruleChecks.filter((c) => ruleReadsCalls(c.rule));
    if (missingRecording && readsCalls.length > 0) {
      note('checks', 'skipped', readsCalls.map((c) => `skipped:${c.key}`));
      return;
    }
    await checksStage(p, 'post');
    note('checks', p.warnings.length > 0 ? 'warned' : ruleChecks.some((c) => ruleReadsCalls(c.rule)) ? 'passed' : 'skipped', p.warnings.map((w) => w.key));
  });

  await guarded('transforms', async () => {
    await transformsStage(p);
    note('transforms', ((t.transforms ?? []) as Transform[]).some(isRuleTransform) ? 'passed' : 'skipped');
  });

  if (functionChecks.length > 0) note('checks', 'skipped', functionChecks.map((c) => `skipped:${c.key}`));
  if (functionTransforms.length > 0) note('transforms', 'skipped', functionTransforms.map((x) => `skipped:${x.key}`));
  // nothing is committed, queued or timed by a sample
  for (const stage of ['commit', 'post_actions', 'timers'] as const) note(stage, 'skipped');

  const stages = STAGES.map((stage): SampleStageOutcome => {
    const e = out.get(stage) ?? { statuses: [], keys: [] };
    return { stage, actual: worst(e.statuses), keys: [...new Set(e.keys)].sort() };
  });
  return { stages, committed: !stages.some((s) => s.actual === 'failed'), values: { columns: { ...(p.values.columns as Record<string, unknown>) }, context: { ...p.values.context } }, errors };
}
