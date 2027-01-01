import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CommitEffect, NamedCheck, PreCall, StateTimer } from "@wb/types";
import { ANYWHERE_GAP, anywherePosition, effectsBadgeLabel, hasAnywhere, stateBadges, stateEmitterCounts, transitionBadges } from "./badges.ts";

const c = (key: string) => ({ key, label: key, rule: { "==": [1, 1] }, message: key, severity: "block" }) as NamedCheck;
const p = (key: string) => ({ key, operation: "erp.lookup", inputs: {}, map: {}, pass: true, message: key, timeoutMs: 1000, maxAgeMinutes: 10 }) as PreCall;
const timer = (key: string) =>
  ({ id: key, versionId: "v", stateId: "s", key, afterMinutes: 5, businessHours: false, action: "notify", transitionKey: null, roles: [], channel: "in_app" }) as StateTimer;

describe("[builder-ui] canvas badges", () => {
  test("counts every pipeline stage", () =>
    assert.deepEqual(transitionBadges({ checks: [c("a"), c("b")], preCalls: [p("erp")], transforms: [] }, 1), {
      checks: 2,
      apiChecks: 1,
      transforms: 0,
      postActions: 1,
    }));

  test("state badges", () => assert.deepEqual(stateBadges([timer("esc")], true, 2), { timers: 1, waits: true, locks: 2 }));

  test("an empty transition and state have zero badges", () => {
    assert.deepEqual(transitionBadges({ checks: [], preCalls: [], transforms: [] }, 0), { checks: 0, apiChecks: 0, transforms: 0, postActions: 0 });
    assert.deepEqual(stateBadges([], false, 0), { timers: 0, waits: false, locks: 0 });
  });

  test("in-commit effects and system-only add FX and system badges; without them the result is unchanged", () => {
    const fx = (key: string) => ({ key, kind: "create_row", table: "t2", values: { a: "x" } }) as CommitEffect;
    const base = { checks: [], preCalls: [], transforms: [] };
    assert.deepEqual(transitionBadges({ ...base, commitEffects: [fx("a"), fx("b")], systemOnly: true }, 0), { checks: 0, apiChecks: 0, transforms: 0, postActions: 0, effects: 2, system: true });
    assert.deepEqual(transitionBadges({ ...base, commitEffects: [], systemOnly: false }, 0), { checks: 0, apiChecks: 0, transforms: 0, postActions: 0 });
    assert.equal(effectsBadgeLabel(3), "FX 3");
  });
});

describe("[builder-ui] canvas state emitters and the anywhere node", () => {
  test("counts a state's emitters on enter and on exit separately; other states and hooks are ignored", () => {
    const e = (stateKey: string | undefined, emitOn: string) => ({ stateKey, emitOn });
    const all = [e("a", "state_enter"), e("a", "state_enter"), e("a", "state_exit"), e("b", "state_enter"), e(undefined, "run_start"), e("a", "transition")];
    assert.deepEqual(stateEmitterCounts(all, "a"), { enter: 2, exit: 1 });
    assert.deepEqual(stateEmitterCounts(all, "c"), { enter: 0, exit: 0 });
  });

  test("the 'from anywhere' node sits left of the states, level with their middle; no states → origin", () => {
    assert.deepEqual(anywherePosition([{ position: { x: 100, y: 0 } }, { position: { x: 400, y: 200 } }]), { x: 100 - ANYWHERE_GAP, y: 100 });
    assert.deepEqual(anywherePosition([]), { x: 0, y: 0 });
  });

  test("a transition draws from the anywhere node when it has no source state", () => {
    assert.equal(hasAnywhere([{ fromStateKey: "a" }, { fromStateKey: "" }]), true);
    assert.equal(hasAnywhere([{ fromStateKey: "a" }]), false);
  });
});
