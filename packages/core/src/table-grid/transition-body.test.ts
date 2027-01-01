import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildTransitionBody } from "./transition-body.ts";

describe("[ops-ui] buildTransitionBody", () => {
  test("includes the row version when there is a row", () => {
    assert.deepEqual(buildTransitionBody({ a: 1 }, 3, { dryRun: true }), { input: { a: 1 }, expectedVersion: 3, dryRun: true });
  });
  test("keeps version 0 (a real row version)", () => {
    assert.equal(buildTransitionBody({}, 0).expectedVersion, 0);
  });
  test("omits the key without a row", () => {
    const body = buildTransitionBody({}, undefined, { confirmWarnings: true });
    assert.equal("expectedVersion" in body, false);
    assert.deepEqual(body, { input: {}, confirmWarnings: true });
  });
});
