import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { StateTimer } from "@wb/types";
import { afterText, escalationSummary } from "./escalation.ts";

const timer = (over: Partial<StateTimer> = {}) => ({ id: "t1", versionId: "v", stateId: "s1", key: "chase", afterMinutes: 120, businessHours: false, action: "escalate", transitionKey: null, roles: ["manager"], channel: "in_app", ...over }) as StateTimer;

describe("[builder-ui] escalation summary", () => {
  test("nothing escalates: no summary", () => {
    assert.equal(escalationSummary({ escalateAfterHours: null, escalationRoles: [] }, "s1", [timer({ action: "notify" }), timer({ action: "fire_transition" })]), null);
  });
  test("the move's own hours alone", () => {
    const s = escalationSummary({ escalateAfterHours: 4, escalationRoles: ["manager"] }, "s1", [], { manager: "Manager" });
    assert.deepEqual(s, { lines: [{ kind: "move", text: "This move: escalates to Manager after 4 h." }], both: false });
  });
  test("a state escalate timer alone, in business hours", () => {
    const s = escalationSummary({ escalateAfterHours: null, escalationRoles: [] }, "s1", [timer({ afterMinutes: 90, businessHours: true, roles: ["a", "b"] })]);
    assert.equal(s?.both, false);
    assert.equal(s?.lines[0]?.text, "State timer chase: escalates to a or b after 90 min of business hours in the state.");
  });
  test("both models: both lines and the conflict flag; only the from-state's timers count", () => {
    const s = escalationSummary({ escalateAfterHours: 4, escalationRoles: [] }, "s1", [timer(), timer({ stateId: "other", key: "x" })]);
    assert.equal(s?.both, true);
    assert.equal(s?.lines.length, 2);
    assert.match(s!.lines[0]!.text, /nobody yet/);
  });
  test("a move from anywhere has no state timers", () => {
    assert.equal(escalationSummary({ escalateAfterHours: null, escalationRoles: [] }, null, [timer()]), null);
  });
  test("durations", () => {
    assert.equal(afterText(60), "1 h");
    assert.equal(afterText(45), "45 min");
  });
});
