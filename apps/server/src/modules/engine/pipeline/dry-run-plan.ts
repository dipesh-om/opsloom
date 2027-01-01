import type { CellValue, PipelineStepResult } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { isObject } from '../../../common/is-object';
import { type EmitterRow, fireOrder, planEmitters } from '../automation/emitters';
import { maskSecretKeys } from '../mask-secret-keys';
import { buildRoot } from '../roots';
import { checkRoot } from './stages/checks.stage';
import type { EngineRuleEnv } from '../rule-support';
import type { PipelineContext } from './pipeline-context';

// SP2-01: what a dry run says about the post-actions. The move is not made, so nothing is queued and no connector is called:
// the emitters that WOULD fire are planned by the commit's own `planEmitters` and reported as skipped steps.

/** A planned step's `inputs` weigh at most this (JSON bytes); above it they are left out of the step. */
export const PLANNED_INPUTS_BYTES = 16 * 1024;

/**
 * One `skipped` step per post-action the move would queue, in firing order, rendered the way the commit's outbox renders them
 * (`OutboxRunMoveHook.#root`: `calls` empty, no `transforms`, the row after the move, the run's final status). A connector step
 * names its operation and carries its rendered inputs (secret-looking keys masked, capped); other targets carry none. The row is
 * the one the CALLER may see, with this move's mapped columns and new status laid over it: a hidden column renders empty.
 * Only call this for a caller with design rights (the graph redaction hides emitters from everyone else). An emitter whose
 * inputs cannot be rendered is a `failed` step (the real move would be `422 invalid_inputs`) and one whose condition calls a
 * rule that could not run is a `warned` step (the real move would not fire it); nothing is thrown. `env` carries the rules the
 * emitter conditions call.
 */
export function plannedPostActionSteps(p: PipelineContext, env?: EngineRuleEnv): PipelineStepResult[] {
  const to = p.version.states.find((s) => s.key === p.toStateKey);
  const from = p.version.states.find((s) => s.key === p.fromStateKey);
  if (!to) return [];
  const emitters: EmitterRow[] = p.version.emitters
    .filter((e) => e.enabled)
    .map((e) => ({
      id: e.id,
      versionId: e.versionId,
      emitOn: e.emitOn,
      // keys stand in for ids: `candidates` only compares them with the ids passed below
      stateId: e.stateKey ?? null,
      transitionId: e.transitionKey ?? null,
      target: e.target,
      config: e.config,
      condition: e.condition ?? null,
      payloadMapping: e.payloadMapping ?? {},
      retry: e.retry ?? null,
      onFailure: e.onFailure ?? null,
      writeBack: e.writeBack ?? null,
      transform: e.transform ?? null,
      enabled: e.enabled,
      position: e.position ?? 0,
    }));
  if (emitters.length === 0) return [];
  const steps: PipelineStepResult[] = [];
  try {
    const base = checkRoot(p);
    const statusKey = p.table ? ([...p.table.columnsByKey.values()].find((c) => c.id === p.run.status_column_id)?.key ?? null) : null;
    // only columns the caller already sees take a mapped value: a value mapped into one they cannot read must not reach the plan
    const visible = p.row?.values ?? {};
    const mapped = Object.fromEntries(Object.entries(p.values.columns as Record<string, CellValue>).filter(([k]) => Object.hasOwn(visible, k)));
    const row = p.row ? ({ ...visible, ...mapped, ...(statusKey !== null ? { [statusKey]: p.toStateKey } : {}) } as Record<string, CellValue>) : null;
    const root = buildRoot({
      row,
      run: { ...base.run, state: to.key, status: to.kind === 'final' ? 'completed' : to.kind === 'error' ? 'failed' : 'running', context: { ...base.run.context, ...p.values.context } },
      input: p.input,
      actor: base.actor,
      now: base.now,
      calls: {},
      transition: { key: p.transition.key, name: p.transition.name },
      ...(from ? { from: { key: from.key, name: from.name } } : {}),
      to: { key: to.key, name: to.name },
    });
    const hooks = fireOrder(from ? { kind: from.kind } : null, p.transition, { kind: to.kind }).map((hook) => ({
      hook,
      at: hook === 'state_exit' ? { stateId: from?.key } : hook === 'state_enter' ? { stateId: to.key } : hook === 'transition' ? { transitionId: p.transition.key } : {},
    }));
    for (const h of hooks) {
      const couldNotRun: EmitterRow[] = [];
      const plans = planEmitters(emitters, h.hook, h.at, root, env, (id) => {
        const e = emitters.find((x) => x.id === id);
        if (e) couldNotRun.push(e);
      });
      for (const e of couldNotRun) {
        steps.push({ stage: 'post_actions', key: e.id, status: 'warned', message: 'condition could not be evaluated: a rule it calls could not run, so this post-action would not fire', durationMs: 0, planned: { emitOn: e.emitOn, target: e.target } });
      }
      for (const plan of plans) {
        const planned: NonNullable<PipelineStepResult['planned']> = { emitOn: plan.emitter.emitOn, target: plan.target };
        if (plan.target === 'connector') {
          if (typeof plan.config.operation === 'string') planned.operation = plan.config.operation;
          const inputs = maskSecretKeys(plan.inputsSnapshot ?? {});
          if (Buffer.byteLength(JSON.stringify(inputs), 'utf8') <= PLANNED_INPUTS_BYTES) planned.inputs = isObject(inputs) ? inputs : {};
        }
        steps.push({ stage: 'post_actions', key: plan.emitter.id, status: 'skipped', message: 'dry run', durationMs: 0, planned });
      }
    }
  } catch (err) {
    // a template that throws (the real move would fail the same way): one failed step, never a 500 for the rehearsal; no text of the error (it may quote a value)
    steps.push({ stage: 'post_actions', status: 'failed', message: err instanceof PlatformError ? err.message : 'a post-action could not be planned', durationMs: 0 });
  }
  return steps;
}
