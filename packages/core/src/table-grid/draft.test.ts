import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { changedKeys, draftRowOf, hasAnyValue, toCreateValues, DRAFT_ROW_LABEL } from "./draft.ts";

const cols = [
  { key: "name", type: "text" },
  { key: "amount", type: "number" },
  { key: "done", type: "checkbox" },
  { key: "vendor", type: "link" },
  { key: "tags", type: "multi_select" },
] as const;

describe("[ops-ui] new row values", () => {
  test("only entered values are sent; false and 0 are values; links go as ids", () => {
    assert.deepEqual(
      toCreateValues(cols, { name: "", amount: 0, done: false, vendor: { id: "v1", title: "V1" }, tags: [], stray: "x" }),
      { amount: 0, done: false, vendor: "v1" },
    );
  });
  test("a draft with nothing entered has no value", () => {
    assert.equal(hasAnyValue(cols, { name: "", tags: [], vendor: null }), false);
    assert.equal(hasAnyValue(cols, { done: false }), true);
    assert.equal(hasAnyValue(cols, { stray: "x" }), false);
  });
  test("the draft row carries its id and values and reads as 'New row'", () => {
    const row = draftRowOf("019a-id", { name: "A" }, new Date("2026-09-30T00:00:00Z"));
    assert.equal(row.id, "019a-id");
    assert.equal(row.displayId, DRAFT_ROW_LABEL);
    assert.deepEqual(row.values, { name: "A" });
    assert.equal(row.version, 0);
  });
  test("changedKeys lists the keys committed after a snapshot (a value typed while the create was in flight)", () => {
    assert.deepEqual(changedKeys({ a: 1, b: "x" }, { a: 1, b: "y", c: 2 }).sort(), ["b", "c"]);
    assert.deepEqual(changedKeys({ a: [1] }, { a: [1] }), []);
    assert.deepEqual(changedKeys({ a: 1 }, {}), ["a"]);
  });
});
