import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PipelineStepResult, TransitionDTO } from "@wb/types";
import { STEPS, TAB_STEP, TRANSITION_TABS, inputFieldCount, stepCounts, stepOf, stepOff, stepVerdicts, whoSummary } from "./steps.ts";

const t = (over: Partial<TransitionDTO> = {}) => ({ allowedRoles: [], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, systemOnly: false, formId: null, checks: [], preCalls: [], transforms: [], commitEffects: [], ...over }) as unknown as TransitionDTO;

describe("[builder-ui] guided transition steps", () => {
  test("every old tab belongs to a step and every step has a tab", () => {
    for (const tab of TRANSITION_TABS) assert.ok((STEPS as readonly string[]).includes(TAB_STEP[tab]));
    for (const step of STEPS) assert.ok(TRANSITION_TABS.some((x) => TAB_STEP[x] === step), step);
  });

  test("old tab names and step names both resolve; others do not", () => {
    assert.equal(stepOf("Checks"), "What must be true");
    assert.equal(stepOf("API checks"), "What must be true");
    assert.equal(stepOf("In-commit effects"), "What changes");
    assert.equal(stepOf("What they fill"), "What they fill");
    assert.equal(stepOf("Nope"), null);
  });

  test("a system-only transition turns off only the steps whose every tab it refuses", () => {
    assert.equal(stepOff("What they fill", true), true);
    assert.equal(stepOff("What must be true", true), false); // Checks stays
    assert.equal(stepOff("What changes", true), false); // effects stay
    assert.equal(stepOff("What they fill", false), false);
  });

  test("counts add up what each step holds", () => {
    const c = stepCounts(t({ allowedRoles: ["a", "b"], checks: [{}] as never, preCalls: [{}, {}] as never, transforms: [{}] as never, commitEffects: [{}] as never }), 3, 4);
    assert.deepEqual(c, { Who: 2, "What they fill": 4, "What must be true": 3, "What changes": 2, After: 3 });
    assert.equal(stepCounts(t({ formId: "f" }), 0, 4)["What they fill"], 1);
  });

  test("the Who sentence names roles and extra rules", () => {
    assert.equal(whoSummary(t()), "Anyone who can edit the record can fire it.");
    assert.equal(whoSummary(t({ allowedRoles: ["hr", "fin"], requireAssignee: true, escalateAfterHours: 24 }), { hr: "HR" }), "People with the role HR or fin can fire it: only the assignee, escalates after 24 h.");
    assert.match(whoSummary(t({ systemOnly: true })), /Only the system/);
  });

  test("the fields count follows a schema, a pending one included", () => {
    assert.equal(inputFieldCount(null), 0);
    assert.equal(inputFieldCount({ properties: { a: {}, b: {} } }), 2);
    assert.equal(stepCounts(t(), 0, inputFieldCount({ properties: { a: {} } }))["What they fill"], 1);
  });
});

const r = (stage: PipelineStepResult["stage"], status: PipelineStepResult["status"], extra: Partial<PipelineStepResult> = {}) => ({ stage, status, durationMs: 0, ...extra }) as PipelineStepResult;

describe("[builder-ui] dry-run verdict per step", () => {
  test("each stage lands on its step; timers on none", () => {
    const v = stepVerdicts([r("access", "passed"), r("input", "passed"), r("checks", "passed"), r("transforms", "passed"), r("post_actions", "skipped"), r("timers", "failed")]);
    assert.deepEqual(Object.keys(v).sort(), ["After", "Who", "What changes", "What must be true", "What they fill"].sort());
    assert.equal(v.Who?.label, "Passed");
    assert.equal(v.After?.label, "Not applied");
  });
  test("checks and API checks share a step; the worst result and its message win", () => {
    const v = stepVerdicts([r("checks", "passed", { key: "a" }), r("pre_calls", "warned", { key: "api", message: "slow" }), r("checks", "failed", { key: "amount_pos", message: "Amount must be positive" })]);
    assert.deepEqual(v["What must be true"], { status: "failed", label: "Failed", message: "amount_pos: Amount must be positive" });
  });
  test("a warning keeps its message; a pass has none; a queued result was not applied", () => {
    const v = stepVerdicts([r("pre_calls", "warned", { message: "slow" }), r("checks", "passed"), r("commit", "queued")]);
    assert.deepEqual(v["What must be true"], { status: "warned", label: "Warning", message: "slow" });
    assert.equal(v["What changes"]?.label, "Not applied");
    assert.equal(stepVerdicts([r("checks", "passed")])["What must be true"]?.message, null);
  });
  test("an empty run says nothing about any step", () => {
    assert.deepEqual(stepVerdicts([]), {});
  });
});
