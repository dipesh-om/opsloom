import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createVisibleTicker, pollTransition } from "./refresh.ts";

describe("[platform-admin] visible-only refresh", () => {
  test("pollTransition", () => {
    assert.equal(pollTransition(false, true), "start");
    assert.equal(pollTransition(true, false), "stop");
    assert.equal(pollTransition(true, true), "none");
    assert.equal(pollTransition(false, false), "none");
  });
  test("no timer while hidden; refresh on show; stop on hide", () => {
    let visible = false;
    let ticks = 0;
    let timers = 0;
    const cleared: unknown[] = [];
    const t = createVisibleTicker({
      ms: 15_000,
      tick: () => void ticks++,
      isVisible: () => visible,
      setInterval: () => ++timers,
      clearInterval: (h) => void cleared.push(h),
    });
    assert.equal(timers, 0);
    visible = true;
    t.onVisibility();
    assert.equal(timers, 1);
    assert.equal(ticks, 1, "ticks once on becoming visible");
    t.onVisibility();
    assert.equal(timers, 1, "no second timer");
    visible = false;
    t.onVisibility();
    assert.deepEqual(cleared, [1]);
    t.stop();
    assert.deepEqual(cleared, [1]);
  });
  test("starts at once when visible at mount, without an extra tick", () => {
    let ticks = 0;
    let timers = 0;
    const t = createVisibleTicker({ ms: 1, tick: () => void ticks++, isVisible: () => true, setInterval: () => ++timers, clearInterval: () => {} });
    assert.equal(timers, 1);
    assert.equal(ticks, 0);
    t.stop();
  });
});
