// The order automatic transitions of a state are tried in: `priority` descending, then `key` (the engine's rule,
// pipeline/automatic.ts). Pure, so the state panel and its tests share one definition.
import type { TransitionDTO } from "@wb/types";

type Ranked = Pick<TransitionDTO, "id" | "key" | "priority" | "isAutomatic">;

/** The state's automatic transitions, first-tried first. */
export function automaticOrder<T extends Ranked>(outgoing: T[]): T[] {
  return outgoing.filter((t) => t.isAutomatic).sort((a, b) => b.priority - a.priority || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * The priority patches that move one automatic transition a place earlier (`-1`) or later (`1`). Priorities are
 * renumbered n-1..0 down the new order so ties never decide it; only the transitions whose value changes are returned.
 * Empty when the move is off either end or the transition is not automatic.
 */
export function moveAutomatic(outgoing: Ranked[], id: string, by: -1 | 1): { id: string; priority: number }[] {
  const list = automaticOrder(outgoing);
  const at = list.findIndex((t) => t.id === id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= list.length) return [];
  const next = [...list];
  [next[at], next[to]] = [next[to]!, next[at]!];
  return next.map((t, i) => ({ id: t.id, priority: next.length - 1 - i })).filter((p) => list.find((t) => t.id === p.id)!.priority !== p.priority);
}
