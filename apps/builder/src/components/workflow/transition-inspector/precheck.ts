// What a transition does when a check cannot be evaluated (a connector is down, a function errors): who is told, and which transition is fired.
import type { TransitionDTO } from "@wb/types";

export type PrecheckFailure = NonNullable<TransitionDTO["onPrecheckFailure"]>;

/** The value to store for a choice of roles to tell and a transition to fire: nothing chosen is `null`, and an empty part is left out. */
export function precheckFailureOf(notify: readonly string[], fireTransition: string | null): PrecheckFailure | null {
  if (notify.length === 0 && !fireTransition) return null;
  return { ...(notify.length > 0 ? { notify: [...notify] } : {}), ...(fireTransition ? { fireTransition } : {}) };
}

/** The same choice read back out of a stored value. */
export function precheckParts(v: TransitionDTO["onPrecheckFailure"]): { notify: string[]; fireTransition: string | null } {
  return { notify: v?.notify ?? [], fireTransition: v?.fireTransition ?? null };
}

/**
 * The transitions the fallback can fire. The run stays in its state after the failure, so only a transition that
 * starts from that same state (or from anywhere, which is `""`) is available; any other would be refused and the
 * fallback would silently do nothing.
 */
export function fireChoices<T extends { id: string; fromStateKey: string }>(transition: { id: string; fromStateKey: string }, all: readonly T[]): T[] {
  return all.filter((t) => t.id !== transition.id && (t.fromStateKey === "" || t.fromStateKey === transition.fromStateKey));
}
