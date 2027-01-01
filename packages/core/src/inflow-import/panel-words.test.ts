import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { nothingNewToAdd, panelWords } from "./panel-words.ts";

describe("[inflow] CSV panel words by surface", () => {
  test("ops staff read plain words: no cursor, no recompute, no MiB, no chunk size", () => {
    const w = panelWords("ops");
    const all = [w.intro, w.nothingWritten, w.checked("Would add 1")].join(" ");
    assert.doesNotMatch(all, /cursor|recompute|MiB|chunk|5,000|storage/i);
    assert.match(w.intro, /Files up to 512 MB\./);
    assert.match(w.nothingWritten, /^Nothing was saved\./);
    assert.match(w.nothingWritten, /Import/);
    assert.equal(w.checked("Would add 1"), "Check finished, nothing was saved. Would add 1.");
  });
  test("ops counts say what a check would do, not what it did", () => {
    const w = panelWords("ops");
    assert.equal(w.counts({ rowsInserted: 3, rowsUpdated: 0, rowsUnchanged: 0, rowsFailed: 0 }), "Would add 3, update 0, leave 0 unchanged, 0 failed");
    assert.doesNotMatch(w.counts({ rowsInserted: 3, rowsUpdated: 0, rowsUnchanged: 0, rowsFailed: 0 }), /inserted/);
  });
  test("a check with nothing new says so instead of inviting an import", () => {
    const w = panelWords("ops");
    assert.match(w.nothingNew, /nothing new to add/);
    assert.doesNotMatch(w.nothingNew, /press Import/i);
  });
  test("nothing new needs no inserted, no updated and no failed rows", () => {
    assert.equal(nothingNewToAdd({ rowsInserted: 0, rowsUpdated: 0, rowsFailed: 0 }), true);
    assert.equal(nothingNewToAdd({ rowsInserted: 0, rowsUpdated: 0, rowsFailed: 4 }), false);
    assert.equal(nothingNewToAdd({ rowsInserted: 1, rowsUpdated: 0, rowsFailed: 0 }), false);
    assert.equal(nothingNewToAdd({ rowsInserted: 0, rowsUpdated: 2, rowsFailed: 0 }), false);
  });
  test("ops keeps the 50 MB upload hint in plain words", () => {
    assert.match(panelWords("ops").intro, /over 50 MB/);
  });
  test("the builder keeps the technical lines", () => {
    const w = panelWords("builder");
    assert.match(w.intro, /512\.0 MiB/);
    assert.match(w.intro, /chunks of 5,000 rows/);
    assert.match(w.nothingWritten, /cursor did not move/);
    assert.equal(w.checked("inserted 1"), "Checked, nothing was written: inserted 1.");
    assert.equal(w.counts({ rowsInserted: 3, rowsUpdated: 0, rowsUnchanged: 0, rowsFailed: 0 }), "inserted 3 · updated 0 · unchanged 0 · failed 0");
  });
});
