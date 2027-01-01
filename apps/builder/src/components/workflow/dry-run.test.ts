import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PipelineStepResult } from "@wb/types";
import { dryRunOutcome, groupSteps, parseDryRunInput, stepLine } from "./dry-run.ts";

const step = (o: Partial<PipelineStepResult> & Pick<PipelineStepResult, "stage" | "status">): PipelineStepResult => ({ durationMs: 1, ...o });

describe("[builder-ui] dry-run input", () => {
  test("empty text is an empty input", () => {
    assert.deepEqual(parseDryRunInput("  "), { ok: true, value: {} });
  });
  test("an object parses", () => {
    assert.deepEqual(parseDryRunInput('{"amount": 5}'), { ok: true, value: { amount: 5 } });
  });
  test("an array, a scalar or broken JSON is refused with a reason", () => {
    for (const t of ["[1]", "3", "null", "{"]) {
      const r = parseDryRunInput(t);
      assert.equal(r.ok, false);
      assert.ok(!r.ok && r.error.length > 0);
    }
  });
});

describe("[builder-ui] dry-run steps", () => {
  test("steps group by stage in pipeline order, the stage status is the worst one", () => {
    const g = groupSteps([
      step({ stage: "checks", key: "a", status: "passed" }),
      step({ stage: "access", status: "passed" }),
      step({ stage: "checks", key: "b", status: "failed" }),
      step({ stage: "post_actions", key: "e1", status: "skipped" }),
    ]);
    assert.deepEqual(g.map((x) => [x.stage, x.status, x.steps.length]), [["access", "passed", 1], ["checks", "failed", 2], ["post_actions", "skipped", 1]]);
  });
  test("a warned stage beats passed, failed beats warned", () => {
    assert.equal(groupSteps([step({ stage: "checks", status: "passed" }), step({ stage: "checks", status: "warned" })])[0]!.status, "warned");
  });
  test("a failing step names its rule key and message", () => {
    assert.equal(stepLine(step({ stage: "checks", key: "amount_limit", status: "failed", message: "Over the limit" })), "amount_limit: Over the limit");
    assert.equal(stepLine(step({ stage: "access", status: "passed" })), "");
  });
  test("outcome: would commit, blocked at the first failing stage, or nothing planned", () => {
    assert.deepEqual(dryRunOutcome([step({ stage: "access", status: "passed" })]), { kind: "ok" });
    assert.deepEqual(dryRunOutcome([step({ stage: "checks", key: "k", status: "failed", message: "no" })]), { kind: "blocked", stage: "checks", key: "k", message: "no" });
    assert.deepEqual(dryRunOutcome([]), { kind: "empty" });
  });
});
