import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type ErrorCode } from "@wb/types";
import { checklistFrom } from "./checklist.ts";
import { actionReducer, canPress, confirmsWarnings, findingsOf, initialActionView, problemOf } from "./action-outcome.ts";

const err = (code: string, details?: unknown, message = `msg ${code}`) => new PlatformHttpError(422, code as ErrorCode, message, details);
const block = { key: "limit", message: "Amount over limit", severity: "block" } as const;
const warn = { key: "weekend", message: "Weekend approval", severity: "warn" } as const;

describe("[ops-ui] take-action red box for an input failure", () => {
  const issues = [{ path: "query_note", expected: "text", message: "Required" }];
  test("type_mismatch shows the same plain message as the checklist line, naming the property", () => {
    const e = err("type_mismatch", { boundary: "transition:raise_query input", issues }, "Required");
    assert.deepEqual(problemOf(e), { kind: "error", message: "query_note is required" });
    assert.equal(problemOf(e).kind === "error" && (problemOf(e) as { message: string }).message, checklistFrom(e)[0]!.message);
  });
  test("type_mismatch without issue details keeps the server message; other codes keep their own text", () => {
    assert.deepEqual(problemOf(err("type_mismatch", undefined, "The run variables do not match the workflow schema")), { kind: "error", message: "The run variables do not match the workflow schema" });
    assert.deepEqual(problemOf(err("function_error", { issues }, "Function failed")), { kind: "error", message: "Function failed" });
  });
});

describe("[ops-ui] take-action view state", () => {
  test("each refusal maps to its problem", () => {
    assert.deepEqual(problemOf(err("warnings_unconfirmed", { warnings: [warn] })), { kind: "warnings", warnings: [warn] });
    assert.deepEqual(problemOf(err("checks_failed", { failures: [block, warn] })), { kind: "failed", failures: [block], warnings: [warn] });
    assert.deepEqual(problemOf(err("precheck_failed", { key: "pool", message: "Vehicle is not in this city's pool" })), { kind: "precheck", key: "pool", message: "Vehicle is not in this city's pool" });
    assert.deepEqual(problemOf(err("row_changed")), { kind: "row_changed" });
    assert.deepEqual(problemOf(err("invalid_form")), { kind: "form" });
    assert.deepEqual(problemOf(err("missing_permission", undefined, "You cannot approve this")), { kind: "error", message: "You cannot approve this" });
    assert.deepEqual(problemOf(new Error("boom")), { kind: "error", message: "boom" });
    assert.deepEqual(problemOf("x"), { kind: "error", message: "The action failed" });
  });

  test("the button: enabled at rest, off while pending, off for a failure, off for unticked warnings", () => {
    assert.equal(canPress(initialActionView, true), true);
    assert.equal(canPress(initialActionView, false), false);
    const pending = actionReducer(initialActionView, { type: "press" });
    assert.equal(canPress(pending, true), false);
    const failed = actionReducer(pending, { type: "refused", error: err("checks_failed", { failures: [block] }) });
    assert.equal(failed.pending, false);
    assert.equal(canPress(failed, true), false);
    const warned = actionReducer(pending, { type: "refused", error: err("warnings_unconfirmed", { warnings: [warn] }) });
    assert.equal(canPress(warned, true), false);
    assert.equal(confirmsWarnings(warned), false);
    const ticked = actionReducer(warned, { type: "review", checked: true });
    assert.equal(canPress(ticked, true), true);
    assert.equal(confirmsWarnings(ticked), true);
  });

  test("a failure with warnings keeps the button off even when ticked", () => {
    const v = actionReducer(actionReducer(initialActionView, { type: "refused", error: err("checks_failed", { failures: [block, warn] }) }), { type: "review", checked: true });
    assert.equal(canPress(v, true), false);
  });

  test("editing the form, or a clean preview, clears the problem and the tick", () => {
    const warned = actionReducer(actionReducer(initialActionView, { type: "refused", error: err("warnings_unconfirmed", { warnings: [warn] }) }), { type: "review", checked: true });
    for (const type of ["form_changed", "preview_clean"] as const) {
      assert.deepEqual(actionReducer(warned, { type }), initialActionView);
    }
  });

  test("row_changed and a plain error leave the button on, so the person can press again", () => {
    for (const code of ["row_changed", "missing_permission"]) {
      const v = actionReducer(initialActionView, { type: "refused", error: err(code, undefined, "m") });
      assert.equal(canPress(v, true), true);
    }
  });
});

describe("[ops-ui] take-action view state, the rest", () => {
  test("a form that fails validation ends the press and clears what the last refusal showed", () => {
    const warned = actionReducer(actionReducer(initialActionView, { type: "refused", error: err("warnings_unconfirmed", { warnings: [warn] }) }), { type: "review", checked: true });
    const pending = actionReducer(warned, { type: "press" });
    const v = actionReducer(pending, { type: "validation_failed" });
    assert.equal(v.pending, false);
    assert.equal(v.reviewed, false);
    assert.deepEqual(v.problem, { kind: "none" });
    assert.equal(canPress(v, true), true);
  });


  test("editing the form while a request is in flight keeps it pending", () => {
    const pending = actionReducer(initialActionView, { type: "press" });
    assert.equal(actionReducer(pending, { type: "form_changed" }).pending, true);
    assert.equal(actionReducer(pending, { type: "preview_clean" }).pending, true);
  });

  test("a new refusal never arrives with the warnings box already ticked", () => {
    const ticked = actionReducer(actionReducer(initialActionView, { type: "refused", error: err("warnings_unconfirmed", { warnings: [warn] }) }), { type: "review", checked: true });
    const again = actionReducer(actionReducer(ticked, { type: "press" }), { type: "refused", error: err("warnings_unconfirmed", { warnings: [warn] }) });
    assert.equal(again.reviewed, false);
    assert.equal(canPress(again, true), false);
    assert.equal(confirmsWarnings(again), false);
  });

  test("every failure and warning shown is listed with its status, a precheck included", () => {
    assert.deepEqual(findingsOf({ kind: "none" }), []);
    assert.deepEqual(findingsOf({ kind: "warnings", warnings: [warn] }), [{ status: "warned", lines: [{ text: "Weekend approval" }] }]);
    assert.deepEqual(findingsOf({ kind: "failed", failures: [block], warnings: [warn] }), [
      { status: "failed", lines: [{ text: "Amount over limit" }] },
      { status: "warned", lines: [{ text: "Weekend approval" }] },
    ]);
    assert.deepEqual(findingsOf({ kind: "precheck", key: "dl_check", message: "DL could not be verified" }), [
      { status: "failed", lines: [{ text: "A check with another system did not pass: DL could not be verified", key: "dl_check" }] },
    ]);
    // a bare id means nothing to a person: no key is shown
    assert.deepEqual(findingsOf({ kind: "precheck", key: "0b1f3c52-6a1e-4b7a-9d52-0c3f6a1e4b7a", message: "x" }), [
      { status: "failed", lines: [{ text: "A check with another system did not pass: x" }] },
    ]);
    assert.deepEqual(findingsOf({ kind: "precheck", message: "" }), [{ status: "failed", lines: [{ text: "A check with another system did not pass" }] }]);
  });
});
