import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type ErrorCode } from "@wb/types";
import { versionAfterRefusal } from "./row-version.ts";

const err = (code: string) => new PlatformHttpError(409, code as ErrorCode, "m");

describe("[ops-ui] row version after a refusal", () => {
  test("after row_changed the next press is made against the refreshed version", async () => {
    assert.equal(await versionAfterRefusal(err("row_changed"), 3, async () => 7), 7);
  });

  test("any other refusal, or a refresh that fails, keeps the version", async () => {
    let asked = 0;
    assert.equal(await versionAfterRefusal(err("checks_failed"), 3, async () => ((asked += 1), 7)), 3);
    assert.equal(asked, 0);
    assert.equal(await versionAfterRefusal(err("row_changed"), 3, async () => undefined), 3);
    assert.equal(await versionAfterRefusal(err("row_changed"), 3, async () => { throw new Error("offline"); }), 3);
    assert.equal(await versionAfterRefusal(new Error("boom"), undefined, async () => 7), undefined);
  });
});
