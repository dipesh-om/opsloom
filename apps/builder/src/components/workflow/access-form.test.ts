import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseHours } from "./access-form.ts";

describe("[builder-ui] escalation hours", () => {
  test("empty means no escalation; a whole number of at least 1 is accepted", () => {
    assert.deepEqual(parseHours(""), { ok: true, value: null });
    assert.deepEqual(parseHours(" "), { ok: true, value: null });
    assert.deepEqual(parseHours("48"), { ok: true, value: 48 });
  });

  test("zero, negatives, fractions and text are refused", () => {
    for (const t of ["0", "-3", "1.5", "abc", "1e3"]) assert.equal(parseHours(t).ok, false, t);
  });
});
