import type { StateDTO, TransitionDTO } from "@wb/types";

export type OutlineGroup = { state: StateDTO | null; transitions: TransitionDTO[] };

/**
 * The text alternative of the canvas: states in canvas order (top to bottom, then left to right), each with the
 * transitions leaving it. Transitions "from anywhere" (`fromStateKey === ''`) have no node on the canvas, so they
 * come first under a `null` state. A transition whose source is not a state of this version goes there too, so
 * none is ever unreachable.
 */
export function outlineGroups(states: StateDTO[], transitions: TransitionDTO[]): OutlineGroup[] {
  const sorted = [...states].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
  const keys = new Set(sorted.map((s) => s.key));
  const anywhere = transitions.filter((t) => !keys.has(t.fromStateKey));
  const groups: OutlineGroup[] = sorted.map((state) => ({ state, transitions: transitions.filter((t) => t.fromStateKey === state.key) }));
  return anywhere.length ? [{ state: null, transitions: anywhere }, ...groups] : groups;
}
