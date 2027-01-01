// The Who step's one-place view of escalation. Two models exist and both stay as they are: a move's own "escalate after N hours to roles"
// (stored on the transition) and a state's timers with the `escalate` action (stored on the state). This only reads them together.
import type { StateTimer, TransitionDTO } from "@wb/types";

export type EscalationSummary = {
  /** One sentence per escalation that applies to this move. */
  lines: { kind: "move" | "state"; text: string }[];
  /** Both models are set: two clocks would escalate the same waiting move. */
  both: boolean;
};

const names = (keys: readonly string[], roleNames: Record<string, string>) => {
  const list = keys.map((k) => roleNames[k] ?? k);
  return list.length === 0 ? "nobody yet (no role chosen)" : list.length === 1 ? list[0]! : `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}`;
};

/** `90` -> "90 min", `120` -> "2 h". */
export function afterText(minutes: number): string {
  return minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
}

/**
 * The escalations that apply to a move: its own hours, and the `escalate` timers of the state it leaves. A move that can fire from any
 * state (`fromStateId` null) has no state timers. Returns null when nothing escalates.
 */
export function escalationSummary(
  t: Pick<TransitionDTO, "escalateAfterHours" | "escalationRoles">,
  fromStateId: string | null,
  timers: readonly StateTimer[],
  roleNames: Record<string, string> = {},
): EscalationSummary | null {
  const lines: EscalationSummary["lines"] = [];
  if (t.escalateAfterHours !== null) lines.push({ kind: "move", text: `This move: escalates to ${names(t.escalationRoles, roleNames)} after ${t.escalateAfterHours} h.` });
  if (fromStateId !== null) {
    for (const timer of timers.filter((x) => x.stateId === fromStateId && x.action === "escalate")) {
      lines.push({ kind: "state", text: `State timer ${timer.key}: escalates to ${names(timer.roles, roleNames)} after ${afterText(timer.afterMinutes)}${timer.businessHours ? " of business hours" : ""} in the state.` });
    }
  }
  return lines.length === 0 ? null : { lines, both: lines.some((l) => l.kind === "move") && lines.some((l) => l.kind === "state") };
}
