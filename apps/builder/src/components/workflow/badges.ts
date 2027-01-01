// The counts shown on canvas edges and nodes. Pure, so the canvas and its tests share one definition.
import type { CommitEffect, NamedCheck, PreCall, StateTimer, Transform } from "@wb/types";

export type TransitionBadges = {
  checks: number;
  apiChecks: number;
  transforms: number;
  postActions: number;
  /** In-commit effects (`FX <n>`); present only when the transition has some. */
  effects?: number;
  /** A system-only transition (`system`); present only when it is one. */
  system?: boolean;
};
export type StateBadges = { timers: number; waits: boolean; locks: number };

/** One count per pipeline stage of a transition; `postActions` is the number of emitters placed on it. */
export function transitionBadges(
  t: { checks: NamedCheck[]; preCalls: PreCall[]; transforms: Transform[]; commitEffects?: CommitEffect[]; systemOnly?: boolean },
  postActions: number,
): TransitionBadges {
  return {
    checks: t.checks.length,
    apiChecks: t.preCalls.length,
    transforms: t.transforms.length,
    postActions,
    ...(t.commitEffects && t.commitEffects.length > 0 ? { effects: t.commitEffects.length } : {}),
    ...(t.systemOnly ? { system: true } : {}),
  };
}

/** The canvas label of the in-commit effects count: `FX 2`. */
export const effectsBadgeLabel = (n: number): string => `FX ${n}`;

/** A state's timers, whether it waits for a signal, and how many locks (column access rules) it holds. */
export function stateBadges(timers: StateTimer[], waitsForSignal: boolean, locks: number): StateBadges {
  return { timers: timers.length, waits: waitsForSignal, locks };
}

/** A state's emitters by hook: those fired on entering it and those fired on leaving it. */
export function stateEmitterCounts(emitters: readonly { stateKey?: string | null; emitOn?: string }[], stateKey: string): { enter: number; exit: number } {
  let enter = 0;
  let exit = 0;
  for (const e of emitters) {
    if (e.stateKey !== stateKey) continue;
    if (e.emitOn === "state_enter") enter++;
    else if (e.emitOn === "state_exit") exit++;
  }
  return { enter, exit };
}

/** How far left of the leftmost state the "from anywhere" node sits (its own width is about 91: about 54 clear for the edge; it was 260, which took 169px of a 588px pane at 820). */
export const ANYWHERE_GAP = 145;

/** Where the canvas draws the single "from anywhere" node: left of the states, level with their middle. */
export function anywherePosition(states: readonly { position: { x: number; y: number } }[]): { x: number; y: number } {
  if (states.length === 0) return { x: 0, y: 0 };
  const xs = states.map((s) => s.position.x);
  const ys = states.map((s) => s.position.y);
  return { x: Math.min(...xs) - ANYWHERE_GAP, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
}

/** Whether any transition can be fired from any state (`fromStateKey === ''`), so the canvas needs the anywhere node. */
export const hasAnywhere = (transitions: readonly { fromStateKey: string }[]): boolean => transitions.some((t) => t.fromStateKey === "");
