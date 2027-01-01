import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { anyIncomplete, formulaKey, withValidity, type Incomplete } from "./validity.ts";

describe("[rules] transform validity bookkeeping", () => {
  test("an unparsable expression blocks, and removing the transform (unmount reports true) unblocks", () => {
    let m: Incomplete = {};
    m = withValidity(m, formulaKey(7), false);
    assert.ok(anyIncomplete(m));
    m = withValidity(m, formulaKey(7), true); // what the unmount cleanup reports
    assert.ok(!anyIncomplete(m));
    assert.deepEqual(m, {});
  });
  test("removing one transform leaves another's block in place", () => {
    let m: Incomplete = withValidity(withValidity({}, formulaKey(1), false), formulaKey(2), false);
    m = withValidity(m, formulaKey(1), true);
    assert.ok(anyIncomplete(m));
    assert.deepEqual(Object.keys(m), [formulaKey(2)]);
  });
  test("unchanged reports keep the same object", () => {
    const m = { a: true };
    assert.equal(withValidity(m, "a", false), m);
    assert.equal(withValidity(m, "b", true), m);
  });
});
