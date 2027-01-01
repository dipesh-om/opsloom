import { renderText } from '@wb/forms/logic';
import type { EmitOn, EmitterTarget, JsonLogic, PostAction } from '@wb/types';
import type { Selectable } from 'kysely';
import type { Emitters } from '../../../db/schema.generated';
import { PlatformError } from '../../../common/errors';
import { defaultPayload, type EngineRoot } from '../roots';
import type { EngineRuleEnv } from '../rule-support';
import { passesChecked, renderMapping } from '../templates';
import { isObject } from '../../../common/is-object';
import { notifyRender, type NotifyRender } from './notify-render';

// Track D Task 8: which emitters fire for a move, and what they carry. Pure; `outbox.ts` writes the result.

/** An `emitters` row, camelCased (the plan's `EmitterRow`). Same fields as `PostAction`, plus where it hangs. */
export interface EmitterRow {
  id: string;
  versionId: string;
  emitOn: EmitOn;
  stateId: string | null;
  transitionId: string | null;
  target: EmitterTarget;
  config: Record<string, unknown>;
  condition: JsonLogic | null;
  payloadMapping: Record<string, unknown>;
  retry: PostAction['retry'];
  onFailure: PostAction['onFailure'];
  writeBack: PostAction['writeBack'];
  transform: PostAction['transform'];
  enabled: boolean;
  position: number;
}

export function toEmitterRow(r: Selectable<Emitters>): EmitterRow {
  return {
    id: r.id,
    versionId: r.version_id,
    emitOn: r.emit_on as EmitOn,
    stateId: r.state_id,
    transitionId: r.transition_id,
    target: r.target as EmitterTarget,
    config: (r.config ?? {}) as Record<string, unknown>,
    condition: (r.condition as JsonLogic | null) ?? null,
    payloadMapping: (r.payload_mapping as Record<string, unknown> | null) ?? {},
    retry: (r.retry as PostAction['retry']) ?? null,
    onFailure: (r.on_failure as PostAction['onFailure']) ?? null,
    writeBack: (r.write_back as PostAction['writeBack']) ?? null,
    transform: (r.transform as PostAction['transform']) ?? null,
    enabled: r.enabled,
    position: r.position,
  };
}

/** One emitter that fired: what its event/job carries, with the parts that must reflect the commit rendered now. */
export interface EmitPlan {
  emitter: EmitterRow;
  target: EmitterTarget;
  /** The emitter's config; a `notify` emitter's `title` and `body` are rendered over the root + `{payload}` at commit. */
  config: Record<string, unknown>;
  payload: unknown;
  /** (Rev 7b F7) a `connector` emitter's `config.inputs` rendered at commit over `{payload, run, row, ...}`. */
  inputsSnapshot?: Record<string, unknown>;
  /** a `notify` emitter's raw templates and a snapshot of the root, so its handler can render the text again for a recipient who reads less than the engine (see `notify-render.ts`). */
  render?: NotifyRender;
}


/** Enabled emitters of `hook` that hang on the move's state or transition, in firing order (`position`, then id). */
export function candidates(emitters: EmitterRow[], hook: EmitOn, m: { stateId?: string; transitionId?: string }): EmitterRow[] {
  const matches = (e: EmitterRow): boolean => {
    if (!e.enabled || e.emitOn !== hook) return false;
    if (hook === 'state_enter' || hook === 'state_exit') return m.stateId !== undefined && e.stateId === m.stateId;
    if (hook === 'transition') return m.transitionId !== undefined && e.transitionId === m.transitionId;
    return true;
  };
  return emitters.filter(matches).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The most a connector's `inputsSnapshot` may weigh (JSON bytes): it is stored in the job's payload. */
export const INPUTS_SNAPSHOT_BYTES = 256 * 1024;

/**
 * (Rev 7b F7) The connector's `inputs` rendered now, in the move's transaction. A snapshot that cannot be rendered or stored
 * (a template that throws, a value that is not JSON, one over `INPUTS_SNAPSHOT_BYTES`) fails the commit with
 * `422 invalid_inputs`: no job, no transition. The message names the emitter and the reason, never a value.
 */
function snapshotInputs(e: EmitterRow, root: unknown): Record<string, unknown> {
  const fail = (why: string): never => {
    throw new PlatformError('invalid_inputs', `The inputs of the connector post-action ${typeof e.config.operation === 'string' ? `"${e.config.operation}" ` : ''}cannot be rendered: ${why}.`, { emitterId: e.id });
  };
  let inputs: unknown;
  let size: number;
  try {
    inputs = renderMapping(isObject(e.config.inputs) ? e.config.inputs : {}, root);
    size = Buffer.byteLength(JSON.stringify(inputs ?? null), 'utf8');
  } catch {
    return fail('a template failed or a value is not JSON');
  }
  if (size > INPUTS_SNAPSHOT_BYTES) return fail(`the snapshot is larger than ${INPUTS_SNAPSHOT_BYTES} bytes`);
  return isObject(inputs) ? inputs : {};
}

/**
 * Enabled emitters of `hook` that match the move (`state_enter`/`state_exit` the state, `transition` the transition;
 * `run_completed`/`run_failed` hang on neither), ordered by `position` then id, whose condition passes over the root.
 * Payload = `renderMapping(payloadMapping, root)`, or for `{}` the run context (a bound run: `{...context, row}`).
 */
export function planEmitters(emitters: EmitterRow[], hook: EmitOn, m: { stateId?: string; transitionId?: string }, root: EngineRoot, env?: EngineRuleEnv, onRuleError?: (emitterId: string) => void): EmitPlan[] {
  const plans: EmitPlan[] = [];
  for (const e of candidates(emitters, hook, m)) {
    const c = passesChecked(e.condition, root, env);
    // a condition whose rule call errors does not fire; the caller may say so (no values)
    if (c.errored) onRuleError?.(e.id);
    if (!c.passed) continue;
    const payload = Object.keys(e.payloadMapping).length === 0 ? defaultPayload(root) : renderMapping(e.payloadMapping, root);
    const withPayload = { ...root, payload };
    const plan: EmitPlan = { emitter: e, target: e.target, config: e.config, payload };
    if (e.target === 'notify') {
      const config = { ...e.config };
      for (const k of ['title', 'body']) if (typeof config[k] === 'string') config[k] = renderText(config[k], withPayload);
      plan.config = config;
      plan.render = notifyRender(e.config.title, e.config.body, e.payloadMapping, root);
    }
    if (e.target === 'connector') {
      plan.inputsSnapshot = snapshotInputs(e, withPayload);
    }
    plans.push(plan);
  }
  return plans;
}

/**
 * The hooks a move fires, in order: `state_exit` (when it leaves a state) → `transition` (when it names one) →
 * `state_enter` → `run_completed` (final) | `run_failed` (error). A start (`from` null) fires `state_enter` of the initial state.
 */
export function fireOrder(from: { kind: string } | null, transition: object | null, to: { kind: string }): EmitOn[] {
  const order: EmitOn[] = [];
  if (from) order.push('state_exit');
  if (transition) order.push('transition');
  order.push('state_enter');
  if (to.kind === 'final') order.push('run_completed');
  else if (to.kind === 'error') order.push('run_failed');
  return order;
}

/**
 * The chain of the events a move emits (v2 `wf.depth`/`wf.root`): one deeper than the deepest of the run and the job
 * that caused the move (an invoke job's depth; a signal). `job` is only `{depth, rootRunId}` so `applyMove`'s inbound
 * `MoveSpec.chain` can stand in for it.
 */
export function chainFor(
  run: { id: string; depth: number; rootRunId: string | null },
  job?: { depth: number; rootRunId: string | null },
): { depth: number; rootRunId: string } {
  return { depth: Math.max(run.depth, job?.depth ?? 0) + 1, rootRunId: job?.rootRunId ?? run.rootRunId ?? run.id };
}
