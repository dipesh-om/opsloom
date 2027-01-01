import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fireChoices, precheckFailureOf, precheckParts } from "./precheck.ts";

describe("[builder-ui] precheck failure policy", () => {
  test("nothing chosen stores null; an empty part is left out", () => {
    assert.equal(precheckFailureOf([], null), null);
    assert.deepEqual(precheckFailureOf(["ops"], null), { notify: ["ops"] });
    assert.deepEqual(precheckFailureOf([], "retry"), { fireTransition: "retry" });
    assert.deepEqual(precheckFailureOf(["ops", "fin"], "retry"), { notify: ["ops", "fin"], fireTransition: "retry" });
  });

  test("parts read back what was stored", () => {
    assert.deepEqual(precheckParts(null), { notify: [], fireTransition: null });
    assert.deepEqual(precheckParts({ notify: ["ops"] }), { notify: ["ops"], fireTransition: null });
    const v = precheckFailureOf(["a"], "b");
    assert.deepEqual(precheckParts(v), { notify: ["a"], fireTransition: "b" });
  });

  test("the fallback only offers transitions available from the same state, or from anywhere", () => {
    const me = { id: "1", fromStateKey: "draft" };
    const all = [me, { id: "2", fromStateKey: "draft" }, { id: "3", fromStateKey: "review" }, { id: "4", fromStateKey: "" }];
    assert.deepEqual(fireChoices(me, all).map((t) => t.id), ["2", "4"]);
  });
});
