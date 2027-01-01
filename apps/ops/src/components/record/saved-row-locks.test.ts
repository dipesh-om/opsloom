import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

// wb#712: a save's answer has no `locked`; the record page must keep the cached row's state locks (`withSavedDetail` in
// @wb/core, which uses `keepLocks` and is unit-tested there). No render harness here, so pin that every write of the
// cached detail after a save goes through it.
const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
const detailWrites = (src: string) => src.match(/qc\.setQueryData<RowDetailDTO>\(detailKey,[^\n]*/g) ?? [];

describe("[ops-ui] record page keeps state locks after a save", () => {
  test("edit-form: both saves (auto-save and section save) write the detail through withSavedDetail", () => {
    const writes = detailWrites(read("./edit-form.tsx"));
    assert.equal(writes.length, 2);
    for (const w of writes) assert.match(w, /\(d\) => withSavedDetail\(d, updated\)\);$/);
  });
  test("details-panel: a cell save's onRow writes the detail through withSavedDetail", () => {
    const src = read("./details-panel.tsx");
    const onRow = src.slice(src.indexOf("onRow: (next) =>"), src.indexOf("const env"));
    assert.match(onRow, /qc\.setQueryData<RowDetailDTO>\(detailKey, \(d\) => withSavedDetail\(d, next\)\);/);
    assert.equal(detailWrites(src).length, 1);
  });
});
