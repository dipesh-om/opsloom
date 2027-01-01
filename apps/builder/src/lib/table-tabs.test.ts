import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseTab } from "./table-tabs.ts";

describe("[builder-ui] table tabs", () => {
  test("known tabs pass through; anything else is columns", () => {
    assert.equal(parseTab("access"), "access");
    assert.equal(parseTab("checks"), "checks");
    assert.equal(parseTab(["data", "x"]), "data");
    assert.equal(parseTab("nope"), "columns");
    assert.equal(parseTab(undefined), "columns");
  });
});
