import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type ErrorCode, type PipelineStage, type PipelineStepResult, type TransitionResult } from "@wb/types";
import { checklistFrom, isBlocked, plainMessage, warningsOf } from "./checklist.ts";
import { confirmReducer, initialConfirm } from "./confirm-guard.ts";

const step = (stage: PipelineStage, status: PipelineStepResult["status"], key?: string, message?: string): PipelineStepResult => ({
  stage,
  status,
  durationMs: 1,
  ...(key ? { key } : {}),
  ...(message ? { message } : {}),
});
const dry = (steps: PipelineStepResult[]) => ({ committed: false, run: {}, row: null, steps, warnings: [] }) as unknown as TransitionResult;
const httpErr = (status: number, code: ErrorCode, details?: unknown, message = `msg ${code}`) => new PlatformHttpError(status, code, message, details);

describe("[ops-ui] take-action checklist", () => {
  test("maps dry-run steps in stage order", () =>
    assert.deepEqual(
      checklistFrom(dry([step("access", "passed"), step("checks", "failed", "amount_ok", "Amount over limit"), step("checks", "warned", "weekend", "Weekend approval")])).map((i) => [i.stage, i.status, i.message ?? null]),
      [["access", "passed", null], ["checks", "failed", "Amount over limit"], ["checks", "warned", "Weekend approval"]],
    ));
  test("steps arriving out of order are sorted by stage, keeping order within a stage", () =>
    assert.deepEqual(
      checklistFrom(dry([step("commit", "skipped"), step("checks", "passed", "a"), step("pre_calls", "passed", "erp"), step("checks", "passed", "b")])).map((i) => i.key ?? i.stage),
      ["a", "b", "erp", "commit"],
    ));
  test("checks_failed error becomes failed items; precheck_failed a failed pre_calls item", () => {
    assert.equal(checklistFrom(httpErr(422, "checks_failed", { failures: [{ key: "amount_ok", message: "Amount over limit", severity: "block" }] }))[0]!.status, "failed");
    assert.deepEqual(checklistFrom(httpErr(422, "precheck_failed", { key: "erp", message: "Vendor not in ERP" }))[0], {
      stage: "pre_calls",
      key: "erp",
      label: "Checks with other systems",
      showKey: true,
      status: "failed",
      message: "Vendor not in ERP",
    });
  });
  test("transition access errors become a failed access item with the server message", () =>
    assert.equal(checklistFrom(httpErr(403, "four_eyes", undefined, "You submitted this; someone else must approve"))[0]!.message, "You submitted this; someone else must approve"));
});

describe("[ops-ui] take-action checklist errors and helpers", () => {
  test("warnings_unconfirmed maps details.warnings to warned checks items", () =>
    assert.deepEqual(checklistFrom(httpErr(409, "warnings_unconfirmed", { warnings: [{ key: "weekend", message: "Weekend approval", severity: "warn" }] })), [
      { stage: "checks", key: "weekend", label: "Rules", showKey: true, status: "warned", message: "Weekend approval" },
    ]));
  test("invalid_form becomes a failed input item with the server message", () =>
    assert.deepEqual(checklistFrom(httpErr(422, "invalid_form", { errors: { note: "required" } }, "Form is invalid")), [
      { stage: "input", label: "The form is complete", showKey: false, status: "failed", message: "Form is invalid" },
    ]));
  test("an unknown code is a neutral failed line with the server message, never the access line", () =>
    assert.deepEqual(checklistFrom(httpErr(500, "internal" as ErrorCode, undefined, "boom")), [{ stage: "other", label: "This could not be done", showKey: false, status: "failed", message: "boom" }]));
  test("type_mismatch from the input stage is a failed input line that names the property, and is not the access line", () => {
    const items = checklistFrom(httpErr(422, "type_mismatch", { boundary: "transition:raise_query input", issues: [{ path: "query_note", expected: "text", message: "Required" }] }, "Required"));
    assert.deepEqual(items, [{ stage: "input", label: "The details are filled in", showKey: false, status: "failed", message: "query_note is required" }]);
  });
  test("type_mismatch names every property that failed, and other issues keep their own words", () =>
    assert.equal(
      checklistFrom(httpErr(422, "type_mismatch", { issues: [{ path: "a", message: "Required" }, { path: "b.c", message: "Expected number" }, { path: "", message: "Expected object" }] }, "Required"))[0]!.message,
      "a is required; b.c: Expected number; Expected object",
    ));
  test("type_mismatch without issue details keeps the server message, still on the input line", () =>
    assert.deepEqual(checklistFrom(httpErr(422, "type_mismatch", undefined, "The run variables do not match the workflow schema")).map((i) => [i.stage, i.message]), [
      ["input", "The run variables do not match the workflow schema"],
    ]));
  test("the codes the access stage throws stay on the access line", () => {
    for (const code of ["not_found", "row_scope", "transition_role", "transition_condition", "transition_hub_scope", "not_assignee", "four_eyes", "cannot_start"] as const) {
      const [it] = checklistFrom(httpErr(403, code, undefined, `m ${code}`));
      assert.deepEqual([it!.stage, it!.label, it!.status, it!.message], ["access", "You're allowed to do this", "failed", `m ${code}`], code);
    }
  });
  test("codes that are not about access never use the access line", () => {
    for (const code of ["function_error", "rate_limited", "version_conflict", "row_changed", "invalid_values", "validation_failed"] as const) assert.equal(checklistFrom(httpErr(422, code))[0]!.stage, "other", code);
  });
  test("checks_failed with a warn-severity failure is a warned item, not a failed one", () => {
    const items = checklistFrom(
      httpErr(422, "checks_failed", { failures: [{ key: "a", message: "m1", severity: "block" }, { key: "w", message: "m2", severity: "warn" }] }),
    );
    assert.deepEqual(items.map((i) => i.status), ["failed", "warned"]);
  });
  test("checks_failed without details yields no items", () => assert.deepEqual(checklistFrom(httpErr(422, "checks_failed")), []));
  test("isBlocked is true only with a failed item; warningsOf returns only warned items", () => {
    const items = checklistFrom(dry([step("checks", "passed", "a"), step("checks", "warned", "w"), step("checks", "skipped", "s")]));
    assert.equal(isBlocked(items), false);
    assert.deepEqual(warningsOf(items).map((i) => i.key), ["w"]);
    assert.equal(isBlocked([...items, ...checklistFrom(dry([step("commit", "failed")]))]), true);
    assert.equal(isBlocked([]), false);
    assert.deepEqual(warningsOf([]), []);
  });
});

describe("[ops-ui] confirm guard", () => {
  test("a second click while the first request is in flight does not start another", () => {
    const first = confirmReducer(initialConfirm, { type: "click" });
    assert.equal(first.start, true);
    const second = confirmReducer(first.state, { type: "click" });
    assert.equal(second.start, false);
    assert.equal(second.state.pending, true);
  });
  test("the button is free again after the response, and clicks after that start a new request", () => {
    const first = confirmReducer(initialConfirm, { type: "click" });
    const done = confirmReducer(first.state, { type: "settled" });
    assert.equal(done.state.pending, false);
    assert.equal(confirmReducer(done.state, { type: "click" }).start, true);
  });
});

describe("[ops-ui] take-action checklist plain wording", () => {
  test("stage names are plain words", () => {
    const items = checklistFrom(dry((["access", "input", "checks", "pre_calls", "transforms", "commit", "post_actions", "timers"] as const).map((s) => step(s, "passed"))));
    assert.deepEqual(items.map((i) => i.label), ["You're allowed to do this", "The form is complete", "Rules", "Checks with other systems", "Values worked out", "Saved", "Sent afterwards", "Reminders"]);
  });
  test("a step's key shows unless it is a bare id", () => {
    const [named, id, none] = checklistFrom(dry([step("checks", "passed", "max_visits"), step("post_actions", "skipped", "01a1627e-0cfc-7f06-b8a8-7188e2d49325"), step("timers", "skipped")]));
    assert.equal(named!.showKey, true);
    assert.equal(id!.showKey, false);
    assert.equal(none!.showKey, false);
  });
  test("the dry-run message is rewritten, other messages are kept", () => {
    assert.equal(plainMessage("dry run"), "not done yet, this is a preview");
    assert.equal(plainMessage("Amount over limit"), "Amount over limit");
    assert.equal(plainMessage(undefined), undefined);
  });
});
