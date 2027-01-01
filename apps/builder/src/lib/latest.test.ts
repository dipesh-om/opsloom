import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createLatest } from "./latest.ts";

const key = (v: { a?: string; b?: string }) => JSON.stringify(v);

describe("[builder-ui] latest requested URL state", () => {
  test("two quick changes both survive, even before the address has caught up", () => {
    const l = createLatest<{ a?: string; b?: string }>({}, key);
    const first = l.update((cur) => ({ ...cur, a: "1" }));
    const second = l.update((cur) => ({ ...cur, b: "2" }));
    assert.deepEqual(first, { a: "1" });
    assert.deepEqual(second, { a: "1", b: "2" });
  });

  test("the address catching up with an OLDER request does not undo the newer one", () => {
    const l = createLatest<{ a?: string; b?: string }>({}, key);
    l.update((c) => ({ ...c, a: "1" }));
    l.update((c) => ({ ...c, b: "2" }));
    l.observe({ a: "1" });
    assert.deepEqual(l.get(), { a: "1", b: "2" });
    l.observe({ a: "1", b: "2" });
    assert.deepEqual(l.get(), { a: "1", b: "2" });
  });

  test("once settled, the address wins again (back button, a link)", () => {
    const l = createLatest<{ a?: string }>({}, (v) => JSON.stringify(v));
    l.update(() => ({ a: "1" }));
    l.observe({ a: "1" });
    l.observe({ a: "9" });
    assert.deepEqual(l.get(), { a: "9" });
  });

  test("with nothing pending, observe adopts the address", () => {
    const l = createLatest<{ a?: string }>({ a: "x" }, (v) => JSON.stringify(v));
    l.observe({ a: "y" });
    assert.deepEqual(l.get(), { a: "y" });
  });
});
