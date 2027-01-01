import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { syncHeld } from "./held-drafts.ts";

describe("[builder-ui] held drafts", () => {
  test("an unsaved draft is held under its key and given back; a saved one is released", () => {
    const held = new Map<string, { n: number }>();
    syncHeld(held, "a", true, { n: 1 });
    assert.deepEqual(held.get("a"), { n: 1 });
    syncHeld(held, "a", true, { n: 2 });
    assert.deepEqual(held.get("a"), { n: 2 });
    syncHeld(held, "b", true, { n: 9 });
    syncHeld(held, "a", false, { n: 3 });
    assert.equal(held.has("a"), false);
    assert.deepEqual(held.get("b"), { n: 9 });
  });
});
