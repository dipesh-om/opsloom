import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { RowDTO } from "@wb/types";
import { cellKey, expectedVersionFor, freshestRow, raiseStarts, startVersionOf, resolveConflict, settleEntry, withEntry, type CellEntries, type CellEntry } from "./cell-entries.ts";
import { createSequenceGuard } from "./sequence.ts";

const row = (version: number, name = `v${version}`) => ({ id: "r1", version, values: { name } }) as unknown as RowDTO;
const key = cellKey("r1", "name");
const none: CellEntries = new Map();

describe("[ops-ui] cell entry sequencing", () => {
  test("S2: an older save finishing late cannot clear or replace the newer save's pending value", () => {
    const guard = createSequenceGuard();
    const first = guard.next();
    let entries = withEntry(none, key, { value: "one", pending: true });
    const second = guard.next();
    entries = withEntry(entries, key, { value: "two", pending: true });

    // the first request succeeds after the second was started
    const afterSuccess = settleEntry(entries, key, guard.isLatest(first), null);
    assert.equal(afterSuccess, entries);
    assert.deepEqual(afterSuccess.get(key), { value: "two", pending: true });
    // ...or fails
    const failure: CellEntry = { value: "one", pending: false, error: { kind: "invalid", message: "Bad" } };
    assert.equal(settleEntry(entries, key, guard.isLatest(first), failure), entries);

    // the latest one settles normally
    assert.equal(settleEntry(entries, key, guard.isLatest(second), null).has(key), false);
    assert.equal(settleEntry(entries, key, guard.isLatest(second), failure).get(key), failure);
  });

  test("withEntry never mutates its input", () => {
    const base = withEntry(none, key, { value: 1, pending: true });
    withEntry(base, key, null);
    assert.equal(base.has(key), true);
  });

  test("freshestRow takes the highest version and ignores gaps", () => {
    assert.equal(freshestRow(undefined, row(3), row(5), row(4))!.version, 5);
    assert.equal(freshestRow(undefined, undefined), undefined);
  });
});

describe("[ops-ui] conflict resolution", () => {
  const conflict = (current: RowDTO): CellEntry => ({ value: "mine", pending: false, error: { kind: "conflict", message: "Changed by someone else", current } });

  test("S4: Keep mine resends on the freshest version, not the one in the conflict", () => {
    const res = resolveConflict(conflict(row(4)), "mine", row(6));
    assert.equal(res.action, "mine");
    if (res.action === "mine") {
      assert.equal(res.current.version, 6);
      assert.equal(res.value, "mine");
    }
  });
  test("with nothing newer cached the conflict's own row is the base", () => {
    const res = resolveConflict(conflict(row(4)), "mine", row(2));
    assert.equal(res.action === "mine" && res.current.version, 4);
    assert.equal(resolveConflict(conflict(row(4)), "mine").action, "mine");
  });
  test("Reload cell takes the freshest row", () => {
    const res = resolveConflict(conflict(row(4)), "reload", row(6));
    assert.equal(res.action === "reload" && res.current.version, 6);
  });
  test("a cell that is not waiting on a conflict does nothing (a double click acts once)", () => {
    assert.deepEqual(resolveConflict(undefined, "mine"), { action: "none" });
    assert.deepEqual(resolveConflict({ value: 1, pending: true }, "reload"), { action: "none" });
    assert.deepEqual(resolveConflict({ value: 1, pending: false, error: { kind: "invalid", message: "x" } }, "mine"), { action: "none" });
    assert.deepEqual(resolveConflict({ value: 1, pending: false, error: { kind: "conflict", message: "x" } }, "mine"), { action: "drop" });
  });
});

describe("[ops-ui] version an edit is saved against", () => {
  test("a remote change between open and commit still conflicts (the save sends the opening version)", () => {
    assert.equal(expectedVersionFor(5, false, 6), 5);
  });
  test("no remembered version, or a save of the row ahead: the cache's version is used", () => {
    assert.equal(expectedVersionFor(undefined, false, 6), 6);
    assert.equal(expectedVersionFor(5, true, 6), 6);
  });
  test("never newer than the cache", () => {
    assert.equal(expectedVersionFor(7, false, 6), 6);
  });
  test("unknown cached version falls back to the displayed row's", () => {
    assert.equal(startVersionOf(undefined, 4), 4);
    assert.equal(startVersionOf(5, 4), 5);
    assert.equal(startVersionOf(undefined, undefined), undefined);
  });
  test("Tab chain: our own save raises the next editor's start, a remote change does not", () => {
    const starts = new Map([[cellKey("r1", "city"), 1], [cellKey("r2", "city"), 1]]);
    // edit A saved (v1 -> v2) while editor B was already open on v1
    raiseStarts(starts, "r1", 2);
    assert.equal(starts.get(cellKey("r1", "city")), 2);
    assert.equal(expectedVersionFor(starts.get(cellKey("r1", "city")), false, 2), 2); // no false conflict
    assert.equal(starts.get(cellKey("r2", "city")), 1); // another row is untouched
    raiseStarts(starts, "r1", 1); // never lowered
    assert.equal(starts.get(cellKey("r1", "city")), 2);
  });
});

describe("[ops-ui] start versions are raised by own saves only", () => {
  const src = readFileSync(new URL("./use-cell-save.ts", import.meta.url), "utf8");
  test("raiseStarts runs once, after a successful PATCH in save(), and not in replaceRow (which a conflict choice also calls)", () => {
    assert.equal(src.match(/raiseStarts\(starts\.current/g)?.length, 1);
    const replaceRow = src.slice(src.indexOf("const replaceRow"), src.indexOf("const cachedRow"));
    assert.ok(!replaceRow.includes("raiseStarts"));
    const afterPatch = src.slice(src.indexOf("platform.patch"), src.indexOf("} catch (err)"));
    assert.ok(afterPatch.includes("raiseStarts(starts.current"));
  });
});
