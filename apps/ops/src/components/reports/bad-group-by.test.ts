import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { isBadGroupBy } from "./bad-group-by.ts";

describe("[ops-ui] a refused saved grouping falls back to the report's own grain", () => {
  test("only an invalid_filter with reason bad_group_by counts", () => {
    assert.equal(isBadGroupBy(new PlatformHttpError(422, "invalid_filter", "groupBy takes at most 8 dimension keys", { reason: "bad_group_by" })), true);
    assert.equal(isBadGroupBy(new PlatformHttpError(422, "invalid_filter", "x", { reason: "rollup_too_many_groups" })), false);
    assert.equal(isBadGroupBy(new PlatformHttpError(404, "not_found", "x")), false);
    assert.equal(isBadGroupBy(new Error("network")), false);
    assert.equal(isBadGroupBy(null), false);
  });
});
