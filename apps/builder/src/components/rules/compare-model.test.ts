import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { calcPickerMode, canSignOff, dirtyCount, diffRows, isBuilding, isNoteDirty, mergeNoteResponse, noteDraftValid, shownNote, signOffBlock, signOffConflictText, signOffHint, statusLabel, summaryOf, type ReportLike } from "./compare-model.ts";

const d = (rowId: string, note: string | null = null) => ({ rowId, stored: 1, computed: 2, difference: 1, suggestedCause: null, note });
const report = (over: Partial<ReportLike> = {}): ReportLike => ({
  status: "ready",
  counts: { rows: 5, equal: 3, different: 2, errors: 0 },
  differences: [d("a", "rounding"), d("b", "legacy")],
  ...over,
});

describe("[rules] compare-model", () => {
  test("sign-off needs every difference noted", () => {
    assert.equal(canSignOff(report()), true);
    assert.equal(canSignOff(report({ differences: [d("a", "x"), d("b")] })), false);
    assert.equal(canSignOff(report({ differences: [d("a", "x"), d("b", "   ")] })), false);
  });
  test("sign-off needs a ready report", () => {
    assert.equal(canSignOff(report({ status: "building" })), false);
    assert.equal(canSignOff(report({ status: "failed" })), false);
    assert.equal(canSignOff(report({ status: "signed_off" })), false);
  });
  test("a truncated list cannot be signed off", () => {
    const r = report({ counts: { rows: 900, equal: 100, different: 700, errors: 100 } });
    assert.equal(canSignOff(r), false);
    assert.match(signOffBlock(r) ?? "", /not all differences are listed/i);
  });
  test("no differences can be signed off", () => {
    assert.equal(canSignOff(report({ counts: { rows: 2, equal: 2, different: 0, errors: 0 }, differences: [] })), true);
  });
  test("signOffBlock says why", () => {
    assert.equal(signOffBlock(report()), null);
    assert.match(signOffBlock(report({ differences: [d("a"), d("b", "x")] })) ?? "", /1 difference without a note/);
    assert.match(signOffBlock(report({ differences: [d("a"), d("b")] })) ?? "", /2 differences without a note/);
    assert.match(signOffBlock(report({ status: "building" })) ?? "", /still building/i);
  });
  test("malformed reports never throw", () => {
    for (const bad of [null, undefined, {}, { status: "ready" }, { status: "ready", counts: null, differences: "x" }, { status: "ready", counts: {}, differences: [null, 3, {}] }]) {
      assert.equal(canSignOff(bad as never), false);
      assert.doesNotThrow(() => signOffBlock(bad as never));
      assert.doesNotThrow(() => summaryOf(bad as never));
      assert.ok(Array.isArray(diffRows(bad as never)));
    }
  });
  test("diffRows skips malformed entries and tags notes", () => {
    const rows = diffRows({ differences: [d("a", "n"), null, { rowId: 5 }, d("b")] } as never);
    assert.deepEqual(rows.map((r) => [r.rowId, r.hasNote]), [["a", true], ["b", false]]);
  });
  test("summary and status text", () => {
    assert.deepEqual(summaryOf(report()), { rows: 5, equal: 3, different: 2, errors: 0, listed: 2, noted: 2, truncated: false });
    assert.equal(statusLabel("signed_off"), "Signed off");
    assert.equal(statusLabel("weird"), "Unknown");
    assert.equal(isBuilding({ status: "building" }), true);
    assert.equal(isBuilding(null), false);
  });
  test("a note must be 1 to 2000 characters after trimming", () => {
    assert.equal(noteDraftValid("  "), false);
    assert.equal(noteDraftValid("ok"), true);
    assert.equal(noteDraftValid("x".repeat(2001)), false);
  });
});

describe("[rules] compare-model note and error helpers", () => {
  const rep = (notes: Record<string, string | null>) => ({ status: "ready", counts: { rows: 2, equal: 0, different: 2, errors: 0 }, differences: Object.entries(notes).map(([id, n]) => d(id, n)) }) as ReportLike;
  test("mergeNoteResponse takes only the saved row's note", () => {
    const cached = rep({ a: "old-a", b: "new-b" });
    const response = rep({ a: "new-a", b: null });
    const m = mergeNoteResponse(cached, response, "a");
    assert.deepEqual(m.differences.map((x) => x.note), ["new-a", "new-b"]);
    assert.equal(cached.differences[0]!.note, "old-a");
    assert.equal(mergeNoteResponse(undefined, response, "a"), response);
    assert.equal(mergeNoteResponse(cached, rep({ z: "q" }), "a"), cached);
  });
  test("dirty notes", () => {
    const rows = diffRows(rep({ a: "x", b: null }));
    const drafts = { a: "x ", b: "hello" };
    assert.equal(isNoteDirty(rows[0]!, drafts, true), false);
    assert.equal(isNoteDirty(rows[1]!, drafts, true), true);
    assert.equal(isNoteDirty(rows[1]!, drafts, false), false);
    assert.equal(dirtyCount(rows, drafts, true), 1);
    assert.equal(shownNote(rows[1]!, drafts, true), "hello");
    assert.equal(shownNote(rows[1]!, drafts, false), "");
    assert.equal(shownNote(rows[0]!, {}, true), "x");
  });
  test("sign-off hint warns about unsaved notes", () => {
    assert.equal(signOffHint(null, 0), null);
    assert.match(signOffHint(null, 2)!, /2 notes are unsaved/);
    assert.match(signOffHint("1 difference without a note.", 1)!, /^1 difference without a note\. 1 note is unsaved/);
  });
  test("sign-off conflict text by reason", () => {
    assert.match(signOffConflictText("conflict", { reason: "stale" })!, /start a new comparison/);
    const a = signOffConflictText("conflict", { reason: "invalid_state" });
    assert.ok(a);
    assert.equal(signOffConflictText("conflict", { reason: "unlisted_differences" }), null);
    assert.equal(signOffConflictText("conflict", {}), null);
    assert.equal(signOffConflictText("conflict", null), null);
    assert.equal(signOffConflictText("forbidden", { reason: "stale" }), null);
  });
  test("picker mode falls back to manual when no calc column is listed", () => {
    assert.equal(calcPickerMode("", false, 0), "select");
    assert.equal(calcPickerMode("t", false, 0), "select");
    assert.equal(calcPickerMode("t", true, 0), "manual");
    assert.equal(calcPickerMode("t", true, 2), "select");
  });
});
