// What to tell the designer before a state's kind changes. The server keeps one Start state per version (a unique
// index), and publishing needs a Start and a Done/Failed state: so a second Start is refused here with the reason, and
// the changes that would leave the graph unpublishable, or give a finishing state exits, ask first. Pure, for tests.
import type { StateDTO, TransitionDTO } from "@wb/types";

export type KindChange = { block: string } | { confirm: string } | null;

const terminal = (k: StateDTO["kind"]) => k === "final" || k === "error";

export function kindChange(state: Pick<StateDTO, "id" | "key" | "kind">, next: StateDTO["kind"], states: Pick<StateDTO, "id" | "key" | "name" | "kind">[], transitions: Pick<TransitionDTO, "fromStateKey">[]): KindChange {
  if (next === state.kind) return null;
  const others = states.filter((s) => s.id !== state.id);
  if (next === "initial") {
    const start = others.find((s) => s.kind === "initial");
    if (start) return { block: `"${start.name}" is already the Start state. Make it a Step first, then pick Start here.` };
  }
  if (state.kind === "initial" && !others.some((s) => s.kind === "initial")) return { confirm: "This is the only Start state. Without one runs cannot start and the workflow cannot be published until you pick another." };
  if (terminal(state.kind) && !terminal(next) && !others.some((s) => terminal(s.kind))) return { confirm: "This is the only Done or Failed state. The workflow cannot be published without one." };
  const exits = transitions.filter((t) => t.fromStateKey === state.key).length;
  if (terminal(next) && exits > 0) return { confirm: `A Done or Failed state ends the run, so its ${exits === 1 ? "transition out" : `${exits} transitions out`} would never fire.` };
  return null;
}
