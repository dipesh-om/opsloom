import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createSequenceGuard } from "./sequence.ts";

describe("[ops-ui] sequence guard", () => {
  test("only the latest ticket is current", () => {
    const g = createSequenceGuard();
    const a = g.next();
    const b = g.next();
    assert.equal(g.isLatest(a), false);
    assert.equal(g.isLatest(b), true);
    assert.equal(g.latest(), b);
  });

  test("tickets strictly increase", () => {
    const g = createSequenceGuard();
    const seen = [g.next(), g.next(), g.next()];
    assert.ok(seen[0] < seen[1] && seen[1] < seen[2]);
  });

  test("before any ticket nothing is latest", () => {
    const g = createSequenceGuard();
    assert.equal(g.latest(), 0);
    assert.equal(g.isLatest(1), false);
  });

  test("an out-of-order response from an older request is rejected", () => {
    const g = createSequenceGuard();
    const first = g.next();
    const second = g.next();
    // second resolves first, then first arrives late
    assert.equal(g.isLatest(second), true);
    assert.equal(g.isLatest(first), false);
  });

  test("guards are independent", () => {
    const a = createSequenceGuard();
    const b = createSequenceGuard();
    const ta = a.next();
    a.next();
    const tb = b.next();
    assert.equal(a.isLatest(ta), false);
    assert.equal(b.isLatest(tb), true);
  });
});
