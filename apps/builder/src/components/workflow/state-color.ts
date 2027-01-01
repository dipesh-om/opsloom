import { STATE_KIND_COLORS, type StateDTO } from "@wb/types";

type StateKind = StateDTO["kind"];

/** The colour a state of this kind starts with (Grey, Blue, Green, Red: the builder's own swatches). */
const SUGGESTED: Record<StateKind, string> = STATE_KIND_COLORS;

export function suggestedStateColor(kind: StateKind): string {
  return SUGGESTED[kind];
}

/** The colour to store after a kind change: the new suggestion only when the current colour is unset or still the old kind's suggestion. */
export function colorAfterKindChange(prev: StateKind, next: StateKind, color: string | null | undefined): string {
  const current = color?.trim() ?? "";
  if (current === "" || current.toLowerCase() === SUGGESTED[prev]) return SUGGESTED[next];
  return current;
}
