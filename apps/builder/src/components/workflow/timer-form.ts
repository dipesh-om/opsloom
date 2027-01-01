// The state timer form: a draft of strings the person is typing, and the `StateTimerInput` it makes (or the errors
// that hold it back). Pure, so the card, the "new timer" form and the tests share one definition.
import type { StateTimer, StateTimerInput } from "@wb/types";

export type TimerAction = StateTimer["action"];
export type TimerUnit = "minutes" | "hours";
export type TimerDraft = { key: string; amount: string; unit: TimerUnit; businessHours: boolean; action: TimerAction; transitionKey: string; roles: string[] };
export type TimerErrors = Partial<Record<"key" | "after" | "transition" | "roles", string>>;

const KEY = /^[a-z][a-z0-9_]{0,62}$/;
/** `after_minutes` is an `int` column. */
const MAX_MINUTES = 2_147_483_647;

/** Timers whose key starts with `escalate:` are made by publish from a transition's escalation setting; they are not edited here. */
export const isReservedTimerKey = (key: string): boolean => key.startsWith("escalate:");

export const ACTION_LABEL: Record<TimerAction, string> = {
  escalate: "Escalate to roles",
  fire_transition: "Fire a transition",
  notify: "Notify roles",
};

/**
 * A whole number of hours reads back as hours, anything else as minutes. `unit` is the unit the person is editing in:
 * it is kept while it can say the value (so a saved 120 minutes does not flip to 2 hours under the cursor).
 */
export function draftOfTimer(t: Pick<StateTimer, "key" | "afterMinutes" | "businessHours" | "action" | "transitionKey" | "roles">, unit?: TimerUnit): TimerDraft {
  const whole = t.afterMinutes > 0 && t.afterMinutes % 60 === 0;
  const hours = unit === "minutes" ? false : whole;
  return { key: t.key, amount: String(hours ? t.afterMinutes / 60 : t.afterMinutes), unit: hours ? "hours" : "minutes", businessHours: t.businessHours, action: t.action, transitionKey: t.transitionKey ?? "", roles: t.roles };
}

/** `timer_1`, `timer_2`, … the first key not in `taken`. */
export function newTimerDraft(taken: string[]): TimerDraft {
  let n = 1;
  while (taken.includes(`timer_${n}`)) n++;
  return { key: `timer_${n}`, amount: "24", unit: "hours", businessHours: false, action: "notify", transitionKey: "", roles: [] };
}

export function timerInputOf(stateKey: string, d: TimerDraft): { ok: true; value: StateTimerInput } | { ok: false; errors: TimerErrors } {
  const errors: TimerErrors = {};
  if (isReservedTimerKey(d.key)) errors.key = "Keys starting with escalate: are reserved";
  else if (!KEY.test(d.key)) errors.key = "Lowercase letters, digits and underscores, starting with a letter";
  const n = /^\d+$/.test(d.amount.trim()) ? Number(d.amount.trim()) : NaN;
  const afterMinutes = d.unit === "hours" ? n * 60 : n;
  if (!Number.isSafeInteger(afterMinutes) || afterMinutes < 1 || afterMinutes > MAX_MINUTES) errors.after = d.amount.trim() === "" ? "Enter how long to wait" : "Enter a whole number of at least 1";
  if (d.action === "fire_transition") {
    if (d.transitionKey === "") errors.transition = "Pick the transition to fire";
  } else if (d.roles.length === 0) errors.roles = "Pick at least one role";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const fires = d.action === "fire_transition";
  return { ok: true, value: { stateKey, key: d.key, afterMinutes, businessHours: d.businessHours, action: d.action, transitionKey: fires ? d.transitionKey : null, roles: fires ? [] : d.roles } };
}

/** `2 days`-style reading of a wait for the card title (`48 hours`, `90 minutes`). */
export function describeAfter(afterMinutes: number): string {
  const d = draftOfTimer({ key: "", afterMinutes, businessHours: false, action: "notify", transitionKey: null, roles: [] });
  return `${d.amount} ${d.amount === "1" ? d.unit.slice(0, -1) : d.unit}`;
}
