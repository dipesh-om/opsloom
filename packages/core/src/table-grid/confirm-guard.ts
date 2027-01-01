// Single-flight guard for the take-action Confirm button. React state updates are asynchronous, so a fast double
// click can reach the handler twice before `disabled` renders; the dialog keeps this state in a ref and asks the
// reducer synchronously, so exactly one committing request goes out per confirmation.

export interface ConfirmState {
  pending: boolean;
}
export type ConfirmEvent = { type: "click" } | { type: "settled" };

export const initialConfirm: ConfirmState = { pending: false };

/** `start` is true when this click must send the request. */
export function confirmReducer(state: ConfirmState, event: ConfirmEvent): { state: ConfirmState; start: boolean } {
  if (event.type === "click") return state.pending ? { state, start: false } : { state: { pending: true }, start: true };
  return { state: { pending: false }, start: false };
}
