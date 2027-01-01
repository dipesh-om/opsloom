import type { Trigger } from './pipeline-context';

/** The part of a transition `mayFire` looks at. */
export interface FireSubject {
  key: string;
  isAutomatic: boolean;
  systemOnly: boolean;
}

export type MayFireResult = { ok: true } | { ok: false; message: string };

/**
 * Which transitions each trigger may fire (K's note: non-user actors pass `transitionAccess` outright, so the pipeline
 * decides). A pure rule that runs before stage 1; `PipelineService.fire` turns a refusal into `403 transition_role`.
 *
 * - `user`: anything except a `system_only` transition (02 rev 5: "Only the system runs this transition"). An `is_automatic`
 *   one may be fired by hand (human decision 1 Oct 2026: a "hand-fire", see `PipelineService`): it skips the wait only,
 *   every access rule, condition and check still applies, and it is audited. Roles, conditions, assignee, four-eyes and
 *   row scope are then stage 1's job (`transitionAccess`). The available-transitions list still leaves automatic ones out.
 * - `automatic`: only a transition flagged `is_automatic` (the engine's own follow-ups after a commit or start).
 * - `effect`: only a `system_only` transition (Task 12b: an in-commit `fire_transition` effect fires it as the workflow). A user
 *   can never fire one, and an effect can never fire a transition anyone else may run.
 * - `signal`, `timer`, `fallback`: only the one transition the trigger source is entitled to. `grantedKey` is set by
 *   the caller from the source's own configuration, never from a payload: the invoker's `signal_transition_key`, the
 *   timer's `fire_transition` target, the failing transition's `on_precheck_failure.fireTransition` (or the emitter's
 *   `on_failure.fireTransition`). No `grantedKey` means nothing is granted.
 */
export function mayFire(trigger: Trigger, transition: FireSubject, grantedKey?: string | null): MayFireResult {
  switch (trigger) {
    case 'user':
      if (transition.systemOnly) return { ok: false, message: 'Only the system runs this transition' };
      return { ok: true };
    case 'automatic':
      return transition.isAutomatic ? { ok: true } : { ok: false, message: `"${transition.key}" is not an automatic transition` };
    case 'effect':
      return transition.systemOnly ? { ok: true } : { ok: false, message: `"${transition.key}" is not a system_only transition, so an effect cannot fire it` };
    case 'signal':
    case 'timer':
    case 'fallback':
      return grantedKey != null && grantedKey === transition.key
        ? { ok: true }
        : { ok: false, message: `A ${trigger} trigger may only fire the transition it is configured for, not "${transition.key}"` };
    default:
      return { ok: false, message: 'Unknown trigger' };
  }
}
