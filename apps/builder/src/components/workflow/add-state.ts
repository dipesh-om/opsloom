import type { StateKind } from "@wb/types";
import { KIND_LABEL } from "./node-look.ts";

/** The name a new state of `kind` gets: the kind's label, then "<label> 2", "<label> 3"… past the names already taken. */
export function nextStateName(kind: StateKind, taken: readonly string[]): string {
  const used = new Set(taken);
  let name: string = KIND_LABEL[kind];
  for (let n = 2; used.has(name); n++) name = `${KIND_LABEL[kind]} ${n}`;
  return name;
}

/** A workflow version has one start state (the database forbids a second); every other kind can be added any number of times. */
export function canAddKind(kind: StateKind, states: readonly { kind: StateKind }[]): boolean {
  return kind !== "initial" || !states.some((s) => s.kind === "initial");
}
