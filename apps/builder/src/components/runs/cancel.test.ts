import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CancelRunRequestSchema, type MeDTO, type RunSummaryDTO } from "@wb/types";
import { cancelBody } from "./cancel.ts";
import { canCancelRun } from "./cancel.ts";

const me = (p: Partial<MeDTO>): Pick<MeDTO, "userId" | "role" | "permissions"> => ({ userId: "u1", role: "member", permissions: [], ...p });
const run = (p: Partial<RunSummaryDTO>): Pick<RunSummaryDTO, "status" | "startedBy"> => ({ status: "running", startedBy: "u2", ...p });

describe("[builder-ui] who may cancel a run", () => {
  test("only a running run can be cancelled", () => {
    for (const status of ["completed", "failed", "cancelled"] as const) assert.equal(canCancelRun(me({ role: "owner" }), run({ status })), false, status);
    assert.equal(canCancelRun(me({ role: "owner" }), run({})), true);
  });

  test("the starter can, whatever else they hold", () => {
    assert.equal(canCancelRun(me({}), run({ startedBy: "u1" })), true);
  });

  test("a monitor_runs holder can cancel anyone's run", () => {
    assert.equal(canCancelRun(me({ permissions: ["monitor_runs"] }), run({})), true);
  });

  test("anyone else can't; a run without a starter is not theirs", () => {
    assert.equal(canCancelRun(me({}), run({})), false);
    assert.equal(canCancelRun(me({}), run({ startedBy: null })), false);
    assert.equal(canCancelRun(me({ permissions: ["manage_tables"] }), run({})), false);
  });

  test("the request body is {} or {reason}, both valid for the strict schema", () => {
    assert.deepEqual(cancelBody("  "), {});
    assert.deepEqual(cancelBody(" too slow "), { reason: "too slow" });
    assert.equal(CancelRunRequestSchema.safeParse(cancelBody("")).success, true);
    assert.equal(CancelRunRequestSchema.safeParse(cancelBody("x")).success, true);
  });
});
