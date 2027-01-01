import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeRename, RUN_VARIABLE_KEY_RE, renameHeadline } from "./rename-key.ts";

describe("[builder-ui] rename summary: describeRename", () => {
  it("lists only non-zero counts, singular or plural, and totals the rewritten ones", () => {
    const d = describeRename({ rewritten: { stateTimers: 2, fourEyes: 1, invokers: 0 }, kept: { invokers: 3, testSamples: 0 } });
    assert.deepEqual(d.rewritten, ["2 timers", "1 four-eyes rule"]);
    assert.deepEqual(d.kept, ["3 signal invokers"]);
    assert.equal(d.total, 3);
  });
  it("names the failure-policy fallbacks that move with a transition key", () => {
    const d = describeRename({ rewritten: { onPrecheckFailure: 1, emitterFallbacks: 2 }, kept: {} });
    assert.deepEqual(d.rewritten, ["1 check-failure fallback", "2 emitter fallbacks"]);
    assert.equal(d.total, 3);
  });
  it("names the places a run variable is rewritten", () => {
    const d = describeRename({ rewritten: { schema: 1, transitions: 3, emitters: 1, startChecks: 1, startEffects: 0 }, kept: {} });
    assert.deepEqual(d.rewritten, ["1 declaration", "3 transitions", "1 emitter", "1 start-check set"]);
    assert.equal(d.total, 6);
  });
  it("accepts only token-addressable run variable keys", () => {
    for (const ok of ["amount", "_x", "Amount2", "a_b"]) assert.ok(RUN_VARIABLE_KEY_RE.test(ok), ok);
    for (const bad of ["", "1x", "has space", "a.b", "a-b", "a}}", "run", "context"]) assert.ok(!RUN_VARIABLE_KEY_RE.test(bad), bad);
  });
  it("names the references a run variable rename cannot follow", () => {
    const d = describeRename({ rewritten: { schema: 1 }, kept: { inputFields: 3, functionBindings: 1, defaultPayloadEmitters: 2, forms: 1 } });
    assert.deepEqual(d.kept, ["3 input fields that fill it by name", "1 function that is given the whole run", "2 emitters that send the whole run", "1 form that reads it"]);
  });
  it("falls back to the raw name for a count it has no label for", () => {
    assert.deepEqual(describeRename({ rewritten: { somethingNew: 2 }, kept: {} }).rewritten, ["2 somethingNew"]);
  });
});

describe("[builder-ui] rename summary: renameHeadline", () => {
  it("says what will change", () => {
    assert.equal(renameHeadline(0), "Nothing else refers to the old key.");
    assert.equal(renameHeadline(1), "1 reference will change.");
    assert.equal(renameHeadline(4), "4 references will change.");
  });
  it("does not say nothing refers to the key when references are only kept", () => {
    assert.equal(renameHeadline(0, true), "No references will change.");
  });
});
