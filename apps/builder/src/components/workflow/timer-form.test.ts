import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { StateTimer } from "@wb/types";
import { describeAfter, draftOfTimer, isReservedTimerKey, newTimerDraft, timerInputOf, type TimerDraft } from "./timer-form.ts";

const timer = (over: Partial<StateTimer> = {}): StateTimer => ({ id: "t1", versionId: "v", stateId: "s", key: "nudge", afterMinutes: 2880, businessHours: true, action: "escalate", transitionKey: null, roles: ["mgr"], channel: "in_app", ...over });
const draft = (over: Partial<TimerDraft> = {}): TimerDraft => ({ ...draftOfTimer(timer()), ...over });

describe("[builder-ui] state timers", () => {
  test("48 hours are stored as 2880 minutes; a whole number of hours reads back as hours", () => {
    const r = timerInputOf("review", draft({ amount: "48", unit: "hours" }));
    assert.deepEqual(r, { ok: true, value: { stateKey: "review", key: "nudge", afterMinutes: 2880, businessHours: true, action: "escalate", transitionKey: null, roles: ["mgr"] } });
    assert.deepEqual([draftOfTimer(timer()).amount, draftOfTimer(timer()).unit], ["48", "hours"]);
    assert.deepEqual([draftOfTimer(timer({ afterMinutes: 90 })).amount, draftOfTimer(timer({ afterMinutes: 90 })).unit], ["90", "minutes"]);
  });

  test("minutes stay minutes; the amount must be a whole number of at least 1", () => {
    const ok = timerInputOf("s", draft({ amount: "45", unit: "minutes" }));
    assert.equal(ok.ok && ok.value.afterMinutes, 45);
    for (const bad of ["", "0", "-5", "1.5", "abc", "1e3", "99999999999"]) {
      const r = timerInputOf("s", draft({ amount: bad }));
      assert.ok(!r.ok && r.errors.after, `"${bad}" is refused`);
    }
  });

  test("notify and escalate need roles; fire a transition needs a transition and sends no roles", () => {
    const none = timerInputOf("s", draft({ action: "notify", roles: [] }));
    assert.ok(!none.ok && none.errors.roles);
    const fire = timerInputOf("s", draft({ action: "fire_transition", transitionKey: "", roles: ["mgr"] }));
    assert.ok(!fire.ok && fire.errors.transition);
    const fired = timerInputOf("s", draft({ action: "fire_transition", transitionKey: "expire", roles: ["mgr"] }));
    assert.deepEqual(fired.ok && [fired.value.transitionKey, fired.value.roles], ["expire", []]);
    const notify = timerInputOf("s", draft({ action: "notify", transitionKey: "expire", roles: ["mgr"] }));
    assert.deepEqual(notify.ok && [notify.value.transitionKey, notify.value.roles], [null, ["mgr"]]);
  });

  test("the key follows the key pattern and never claims the reserved escalate: prefix", () => {
    for (const bad of ["", "Nudge", "1a", "a b", "escalate:x"]) {
      const r = timerInputOf("s", draft({ key: bad }));
      assert.ok(!r.ok && r.errors.key, `"${bad}" is refused`);
    }
    assert.ok(isReservedTimerKey("escalate:submit") && !isReservedTimerKey("nudge"));
  });

  test("a new draft picks a key that is not taken", () => {
    assert.equal(newTimerDraft([]).key, "timer_1");
    assert.equal(newTimerDraft(["timer_1", "timer_2"]).key, "timer_3");
  });

  test("a wait reads as hours when whole, else minutes", () => {
    assert.equal(describeAfter(2880), "48 hours");
    assert.equal(describeAfter(60), "1 hour");
    assert.equal(describeAfter(90), "90 minutes");
  });

  test("the unit the person chose stays after the server value comes back", () => {
    const t = timer({ afterMinutes: 120 });
    assert.deepEqual([draftOfTimer(t, "minutes").amount, draftOfTimer(t, "minutes").unit], ["120", "minutes"]);
    assert.deepEqual([draftOfTimer(t, "hours").amount, draftOfTimer(t, "hours").unit], ["2", "hours"]);
    // hours cannot say 90 minutes: fall back to the derived unit
    assert.deepEqual([draftOfTimer(timer({ afterMinutes: 90 }), "hours").amount, draftOfTimer(timer({ afterMinutes: 90 }), "hours").unit], ["90", "minutes"]);
  });
});
