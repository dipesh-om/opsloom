import assert from "node:assert/strict";
import { test } from "node:test";
import { NARROW_TABS, narrowTabFromHash } from "./record-tabs.ts";

test("the narrow row has Details and the four conversation tabs, in order", () => {
  assert.deepEqual([...NARROW_TABS], ["details", "activity", "comments", "notes", "attachments"]);
});

test("a hash opens its tab; anything else opens Details", () => {
  assert.equal(narrowTabFromHash("#comments"), "comments");
  assert.equal(narrowTabFromHash("#attachments"), "attachments");
  assert.equal(narrowTabFromHash("#activity"), "activity");
  assert.equal(narrowTabFromHash(""), "details");
  assert.equal(narrowTabFromHash("#nope"), "details");
  assert.equal(narrowTabFromHash("#details"), "details");
});
