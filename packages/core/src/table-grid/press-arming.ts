// A key that was already down when the action dialog opened must not press the action (the money path).
// Holding Enter or Space on the menu item picks the action; the key's auto-repeats (Enter) and its release (Space) then
// land on the focused action button and would click it. A press is a key that went down on the button afresh.
// Pure, so it is tested without a browser; the button feeds it keydown, keyup and click.

export interface Arming {
  /** the key currently down on the button is an auto-repeat of one pressed before focus arrived */
  repeating: boolean;
  /** the next keyboard click is the release of such a key */
  swallow: boolean;
}

export const initialArming: Arming = { repeating: false, swallow: false };

export type ArmEvent = { type: "keydown"; repeat: boolean } | { type: "keyup" } | { type: "click"; pointer: boolean };

export function arm(s: Arming, e: ArmEvent): { state: Arming; press: boolean } {
  switch (e.type) {
    case "keydown":
      return { state: { repeating: e.repeat, swallow: false }, press: false };
    case "keyup":
      return { state: { repeating: false, swallow: s.repeating }, press: false };
    case "click":
      // a pointer click had no key down; a click with no key events at all is assistive technology: both press
      return { state: { repeating: s.repeating, swallow: false }, press: e.pointer || (!s.repeating && !s.swallow) };
  }
}

/** The stateful form of `arm`, one per button: feed it the button's events; `click` answers whether that click is a press. */
export function createPressArming() {
  let state = initialArming;
  const feed = (e: ArmEvent) => {
    const r = arm(state, e);
    state = r.state;
    return r.press;
  };
  return {
    keydown: (repeat: boolean) => void feed({ type: "keydown", repeat }),
    keyup: () => void feed({ type: "keyup" }),
    click: (pointer: boolean) => feed({ type: "click", pointer }),
  };
}
