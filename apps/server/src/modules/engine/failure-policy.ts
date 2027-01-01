import type { Problem } from '@wb/types';

/** `transitions.on_precheck_failure` and `emitters.on_failure`: who is told about a failure, and the transition fired in its place. */
export type FailurePolicy = { notify?: string[]; fireTransition?: string } | null | undefined;

const at = (level: Problem['level'], code: string, message: string, path: string): Problem => ({ level, code, message, path });

/**
 * The role keys of a policy's `notify` that do not exist, and the ones listed twice. A role that does not exist is told nobody,
 * so a typo would silently turn the notice off. `level` is `warning` for a disabled emitter (it is not running).
 */
export function policyRoleProblems(policy: FailurePolicy, roles: ReadonlySet<string>, path: string, level: Problem['level'] = 'error'): Problem[] {
  const notify = policy?.notify ?? [];
  const out: Problem[] = [];
  for (const r of notify) if (!roles.has(r)) out.push(at(level, 'unknown_role', `Unknown role '${r}'`, path));
  if (new Set(notify).size !== notify.length) out.push(at('warning', 'fallback_duplicate_notify', 'A role is listed more than once, so its members hear about a failure twice', path));
  return out;
}

/**
 * The fallback transition of a policy: it must be a transition of this version (the engine fires nothing else, so a stale key
 * is a policy that does nothing); `own` is the failing transition (null for an emitter): it must not be its own fallback, and
 * a fallback that leaves a different state than the one the failing move leaves cannot be taken from a run in that state
 * (a warning: the run may be elsewhere). A from-anywhere fallback is always available; a from-anywhere failing move can be
 * in any state, so nothing is said about it.
 */
export function policyTargetProblems(
  policy: FailurePolicy,
  own: { key: string; fromStateKey: string } | null,
  transitions: readonly { key: string; fromStateKey: string }[],
  path: string,
  level: Problem['level'] = 'error',
): Problem[] {
  const key = policy?.fireTransition;
  if (key === undefined || key === '') return [];
  const target = transitions.find((t) => t.key === key);
  if (!target) return [at(level, 'unknown_fallback_transition', `The fallback transition '${key}' does not exist in this version`, path)];
  if (own && own.key === key) return [at(level, 'fallback_self', 'A transition cannot be its own fallback: it just failed', path)];
  if (own && own.fromStateKey !== '' && target.fromStateKey !== '' && target.fromStateKey !== own.fromStateKey) {
    return [at('warning', 'fallback_not_available', `The fallback '${key}' leaves '${target.fromStateKey}', not '${own.fromStateKey}', so it fails for a run that is still in '${own.fromStateKey}'`, path)];
  }
  return [];
}
