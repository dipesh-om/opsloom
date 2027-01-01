import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { initialArming, arm, createPressArming, type ArmEvent } from "./press-arming.ts";

// Run events in order; return whether each click pressed.
const run = (events: ArmEvent[]) => {
  let s = initialArming;
  const pressed: boolean[] = [];
  for (const e of events) {
    const r = arm(s, e);
    s = r.state;
    if (e.type === "click") pressed.push(r.press);
  }
  return pressed;
};
const down = (repeat = false): ArmEvent => ({ type: "keydown", repeat });
const up: ArmEvent = { type: "keyup" };
const key: ArmEvent = { type: "click", pointer: false };
const mouse: ArmEvent = { type: "click", pointer: true };

describe("[ops-ui] a key already down when the dialog opened cannot press the action", () => {
  test("a repeat keydown (Enter held from the menu) does not press, however many repeats", () => {
    assert.deepEqual(run([down(true), key, down(true), key, down(true), key]), [false, false, false]);
  });

  test("the release of the opening key does not press (Space held from the menu)", () => {
    assert.deepEqual(run([down(true), down(true), up, key]), [false]);
  });

  test("a fresh keydown and keyup after the release presses (Enter on keydown, Space on keyup)", () => {
    assert.deepEqual(run([down(true), key, up, down(false), key, up]), [false, true]);
    assert.deepEqual(run([down(true), up, key, down(false), up, key]), [false, true]);
  });

  test("a fresh press is not swallowed by an earlier stray release", () => {
    assert.deepEqual(run([down(true), up, down(false), up, key]), [true]);
  });

  test("a pointer click presses at once, even before any key event", () => {
    assert.deepEqual(run([mouse]), [true]);
    assert.deepEqual(run([down(true), mouse]), [true]);
  });

  test("a click with no key event at all (assistive technology) still presses", () => {
    assert.deepEqual(run([key]), [true]);
  });
});

describe("[ops-ui] createPressArming (what both dialogs' action buttons use)", () => {
  test("a repeating keydown never presses, and its release is swallowed", () => {
    const a = createPressArming();
    a.keydown(true);
    assert.equal(a.click(false), false); // Enter's auto-repeat clicks
    a.keyup();
    assert.equal(a.click(false), false); // Space's release clicks
  });
  test("a fresh key press presses", () => {
    const a = createPressArming();
    a.keydown(false);
    assert.equal(a.click(false), true);
  });
  test("a pointer click presses, even after a held key", () => {
    const a = createPressArming();
    a.keydown(true);
    assert.equal(a.click(true), true);
  });
  test("the release is swallowed once; the next fresh press works", () => {
    const a = createPressArming();
    a.keydown(true);
    a.keyup();
    assert.equal(a.click(false), false);
    a.keydown(false);
    assert.equal(a.click(false), true);
  });
});
