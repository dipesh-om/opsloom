import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createCoalescer } from "./coalesce.ts";

describe("[builder-ui] invalidation coalescer", () => {
  function setup() {
    const timers: { fn: () => void; ms: number; live: boolean }[] = [];
    const flushed: string[][] = [];
    const c = createCoalescer<string>((keys) => flushed.push(keys), 1000, (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => void (t.live = false);
    });
    const fire = () => timers.splice(0).forEach((t) => t.live && t.fn());
    return { c, flushed, fire, timers };
  }
  test("a burst becomes one flush after the window, with each key once", () => {
    const { c, flushed, fire, timers } = setup();
    for (let i = 0; i < 50; i++) c.add(["a", "b"].map((k) => k));
    assert.equal(timers.length, 1, "one timer for the whole burst");
    assert.equal(timers[0]!.ms, 1000);
    assert.deepEqual(flushed, []);
    fire();
    assert.deepEqual(flushed, [["a", "b"]]);
  });
  test("a later event opens a new window", () => {
    const { c, flushed, fire } = setup();
    c.add(["a"]);
    fire();
    c.add(["b"]);
    fire();
    assert.deepEqual(flushed, [["a"], ["b"]]);
  });
  test("cancel drops what is pending", () => {
    const { c, flushed, fire } = setup();
    c.add(["a"]);
    c.cancel();
    fire();
    assert.deepEqual(flushed, []);
  });
});
