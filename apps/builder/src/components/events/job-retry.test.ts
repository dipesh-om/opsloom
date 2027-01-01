import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { JobDTO, MeDTO } from "@wb/types";
import { canRetryJob, retryHint } from "./job-retry.ts";

const me = (p: Partial<MeDTO>): Pick<MeDTO, "role" | "permissions"> => ({ role: "member", permissions: [], ...p });
const job = (status: JobDTO["status"]): Pick<JobDTO, "status"> => ({ status });

describe("[builder-ui] job retry eligibility", () => {
  test("only dead jobs, and only for monitor_runs holders", () => {
    const monitor = me({ permissions: ["monitor_runs"] });
    assert.equal(canRetryJob(monitor, job("dead")), true);
    for (const s of ["pending", "done", "failed"] as const) assert.equal(canRetryJob(monitor, job(s)), false, s);
    assert.equal(canRetryJob(me({}), job("dead")), false);
    assert.equal(canRetryJob(me({ permissions: ["manage_tables"] }), job("dead")), false);
  });

  test("owners and admins hold monitor_runs", () => {
    assert.equal(canRetryJob(me({ role: "owner" }), job("dead")), true);
    assert.equal(canRetryJob(me({ role: "admin" }), job("dead")), true);
  });

  test("a hint says why a job can't be retried", () => {
    assert.equal(retryHint(me({ permissions: ["monitor_runs"] }), job("dead")), null);
    assert.equal(retryHint(me({ permissions: ["monitor_runs"] }), job("done")), "Only dead jobs can be retried");
    assert.equal(retryHint(me({}), job("dead")), "Retrying needs the monitor_runs permission");
  });
});
