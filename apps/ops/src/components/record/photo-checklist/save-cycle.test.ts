import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { discard, edited, initialCycle, send, settle } from "./save-cycle.ts";

describe("[ops-ui] photo checklist editor save cycle", () => {
  test("record page editor still saves and discards as before", () => {
    // edit, save: the draft stays unsaved until the save settles
    let c = edited(initialCycle());
    assert.equal(c.dirty, true);
    c = send(c, '{"old":1}');
    assert.equal(c.saveSent, true);
    c = settle(c, { saving: true, saveError: undefined, baseline: '{"old":1}' });
    assert.equal(c.dirty, true, "still saving");
    c = settle(c, { saving: false, saveError: undefined, baseline: '{"new":1}' });
    assert.equal(c.dirty, false, "saved: clean");
    assert.equal(c.saveSent, false);

    // a refused save keeps the draft as the user left it
    c = send(edited(initialCycle()), "b");
    c = settle(c, { saving: true, saveError: undefined, baseline: "b" });
    c = settle(c, { saving: false, saveError: "refused", baseline: "b" });
    assert.equal(c.dirty, true);
    assert.equal(c.saveSent, false);

    // an edit made while the save was in flight stays unsaved
    c = send(edited(initialCycle()), "b");
    c = edited(c);
    c = settle(c, { saving: true, saveError: undefined, baseline: "b" });
    c = settle(c, { saving: false, saveError: undefined, baseline: "c" });
    assert.equal(c.dirty, true);

    // discard resets everything
    c = discard();
    assert.deepEqual(c, initialCycle());
  });
});
