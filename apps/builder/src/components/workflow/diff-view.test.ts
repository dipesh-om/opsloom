import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { diffSections, emitterLabel } from "./diff-view.ts";

const none = { added: [], removed: [], changed: {} };
describe("[builder-ui] workflow diff view", () => {
  test("only sections with changes, added/removed/changed rows with leaf lines", () => {
    const s = diffSections({
      empty: false,
      settings: { "workflow.name": { from: "A", to: "B" } },
      states: { added: ["review"], removed: ["old"], changed: { start: { name: { from: "start", to: null } } } },
      transitions: none, emitters: none, timers: none,
    });
    assert.deepEqual(s.map((x) => x.title), ["Settings", "States"]);
    assert.deepEqual(s[0]!.rows[0]!.leaves, ['workflow.name: "A" → "B"']);
    assert.deepEqual(s[1]!.rows.map((r) => `${r.kind}:${r.label}`), ["added:review", "removed:old", "changed:start"]);
    assert.deepEqual(s[1]!.rows[2]!.leaves, ['name: "start" → none']);
  });
  test("long values are cut; an empty diff has no sections", () => {
    const big = "x".repeat(200);
    const s = diffSections({ empty: false, settings: { a: { from: big, to: 1 } }, states: none, transitions: none, emitters: none, timers: none });
    assert.ok(s[0]!.rows[0]!.leaves[0]!.length < 120);
    assert.deepEqual(diffSections({ empty: true, settings: {}, states: none, transitions: none, emitters: none, timers: none }), []);
  });
  test("emitter keys read as words", () => {
    assert.equal(emitterLabel("state_enter|done||webhook|0"), "state enter · done · webhook");
    assert.equal(emitterLabel("transition_fire||go|notify|2#1"), "transition fire · go · notify #2#1");
  });
});
