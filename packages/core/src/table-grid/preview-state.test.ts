import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type ErrorCode } from "@wb/types";
import { actionReducer, initialActionView } from "./action-outcome.ts";
import type { ChecklistItem } from "./checklist.ts";
import { dedupeItems, fieldToRevalidate, latestOf, previewOutcome } from "./preview-state.ts";

const err = (code: string, details?: unknown, message = `msg ${code}`) => new PlatformHttpError(422, code as ErrorCode, message, details);
const line = (over: Partial<ChecklistItem>): ChecklistItem => ({ stage: "checks", label: "Rules", showKey: true, status: "passed", ...over });

describe("[ops-ui] the preview never ends or starts a press", () => {
  test("a refused preview is listed and leaves the view, and so a request in flight, exactly as it was", () => {
    const pending = actionReducer(initialActionView, { type: "press" });
    const out = previewOutcome(pending, err("checks_failed", { failures: [{ key: "limit", message: "Amount over limit", severity: "block" }] }));
    assert.equal(out.view, pending);
    assert.equal(out.view.pending, true);
    assert.deepEqual(out.items.map((i) => [i.status, i.message]), [["failed", "Amount over limit"]]);
  });

  test("a refusal that is not a server answer is one failed line with its message", () => {
    const out = previewOutcome(initialActionView, new Error("offline"));
    assert.deepEqual(out.items.map((i) => [i.status, i.message]), [["failed", "offline"]]);
    assert.equal(out.view, initialActionView);
  });

  test("row_changed is listed too, and still leaves the view alone", () => {
    const pending = actionReducer(initialActionView, { type: "press" });
    assert.equal(previewOutcome(pending, err("row_changed", undefined, "The record changed")).view, pending);
  });
});

describe("[ops-ui] a late preview result is dropped", () => {
  test("only the newest request is current", () => {
    const latest = latestOf();
    const first = latest.next();
    const second = latest.next();
    assert.equal(latest.isCurrent(first), false);
    assert.equal(latest.isCurrent(second), true);
  });

  test("a press drops what a started preview would answer", () => {
    const latest = latestOf();
    const started = latest.next();
    latest.invalidate();
    assert.equal(latest.isCurrent(started), false);
  });
});

describe("[ops-ui] the preview lists a repeated step once", () => {
  test("only identical keyed lines merge", () => {
    const a = line({ key: "limit", message: "Over" });
    assert.deepEqual(dedupeItems([a, { ...a }]), [a]);
  });
  test("the same text under different keys stays separate", () => {
    const items = [line({ key: "a", message: "Over" }), line({ key: "b", message: "Over" })];
    assert.equal(dedupeItems(items).length, 2);
  });
  test("the same key with different text stays separate", () => {
    const items = [line({ key: "a", message: "Over" }), line({ key: "a", message: "Under" })];
    assert.equal(dedupeItems(items).length, 2);
  });
  test("two lines with no key stay separate", () => {
    const items = [line({ message: "Over" }), line({ message: "Over" })];
    assert.equal(dedupeItems(items).length, 2);
  });
});

describe("[ops-ui] a field's error clears as soon as its value is valid", () => {
  test("a changed field that shows an error is checked again; one that does not, is not", () => {
    assert.equal(fieldToRevalidate("note", true), "note");
    assert.equal(fieldToRevalidate("note", false), null);
    assert.equal(fieldToRevalidate(undefined, true), null);
  });
});
