import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { JobDTO } from "@wb/types";
import { deadReasonLabel, jobBadge, runStatusBadge } from "./badges.ts";

describe("[builder-ui] run and job status badges", () => {
  test("each run status has its own label and tone", () => {
    assert.deepEqual(runStatusBadge("running"), { label: "Running", tone: "info" });
    assert.deepEqual(runStatusBadge("completed"), { label: "Completed", tone: "success" });
    assert.deepEqual(runStatusBadge("failed"), { label: "Failed", tone: "danger" });
    assert.deepEqual(runStatusBadge("cancelled"), { label: "Cancelled", tone: "muted" });
  });

  test("a dead job says why it died", () => {
    const job = { status: "dead", deadReason: "max_attempts" } as JobDTO;
    assert.deepEqual(jobBadge(job), { label: "Dead", tone: "danger", detail: "Retries used up" });
  });

  test("pending, failed and done jobs", () => {
    assert.deepEqual(jobBadge({ status: "pending", deadReason: null } as JobDTO), { label: "Pending", tone: "info", detail: null });
    assert.deepEqual(jobBadge({ status: "failed", deadReason: null } as JobDTO), { label: "Failed", tone: "warning", detail: null });
    assert.deepEqual(jobBadge({ status: "done", deadReason: null } as JobDTO), { label: "Done", tone: "success", detail: null });
  });

  test("every frozen dead reason has copy; an unknown one reads as a generic death", () => {
    for (const r of ["max_attempts", "max_age", "dead_job", "reconcile_failed", "permanent"] as const) {
      assert.ok(deadReasonLabel(r));
    }
    assert.equal(deadReasonLabel("something_new" as never), "Gave up");
    assert.equal(deadReasonLabel(null), null);
  });
});
