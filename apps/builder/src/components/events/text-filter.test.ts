import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { filterToApply } from "./text-filter.ts";

describe("[builder-ui] text filter", () => {
  test("a typed filter is trimmed before it is applied", () => {
    assert.equal(filterToApply("  run_started ", ""), "run_started");
  });

  test("text that trims to what is already applied changes nothing", () => {
    assert.equal(filterToApply(" abc ", "abc"), null);
    assert.equal(filterToApply("   ", ""), null);
  });

  test("clearing an applied filter applies the empty string", () => {
    assert.equal(filterToApply("", "abc"), "");
  });
});
