import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type UserNotificationPreferences } from "@wb/types";
import { catalogRows, changesBody, isOn, purposeLabel, saveMessage, toggleKey, withoutSent } from "./preferences.ts";

const view: UserNotificationPreferences = {
  preferences: [{ purpose: "task.assigned", channel: "sms", enabled: false }],
  catalog: [
    { purpose: "task.assigned", channels: ["sms", "email"] },
    { purpose: "order.created", channels: ["whatsapp"] },
  ],
};

describe("[ops-ui] notification preferences", () => {
  test("rows are sorted, channels in a fixed order", () => {
    assert.deepEqual(catalogRows(view), [
      { purpose: "order.created", channels: ["whatsapp"] },
      { purpose: "task.assigned", channels: ["email", "sms"] },
    ]);
  });
  test("a toggle is on unless the member opted out", () => {
    assert.equal(isOn(view, { purpose: "task.assigned", channel: "sms" }), false);
    assert.equal(isOn(view, { purpose: "task.assigned", channel: "email" }), true);
  });
  test("only changed toggles are sent: off sends false, on sends null", () => {
    const wanted = new Map([
      [toggleKey({ purpose: "task.assigned", channel: "sms" }), true],
      [toggleKey({ purpose: "task.assigned", channel: "email" }), false],
      [toggleKey({ purpose: "order.created", channel: "whatsapp" }), true],
    ]);
    assert.deepEqual(changesBody(view, wanted), {
      preferences: [
        { purpose: "task.assigned", channel: "sms", enabled: null },
        { purpose: "task.assigned", channel: "email", enabled: false },
      ],
    });
  });
  test("nothing changed sends nothing", () => {
    assert.equal(changesBody(view, new Map([[toggleKey({ purpose: "task.assigned", channel: "sms" }), false]])), null);
  });
  test("labels", () => {
    assert.equal(purposeLabel("order.created"), "Order created");
    assert.equal(purposeLabel("task_assigned"), "Task assigned");
  });
  test("429 names the wait, 403 and 422 are plain", () => {
    assert.match(saveMessage(new PlatformHttpError(429, "rate_limited", "x", { retryAfterSeconds: 1800 })), /30 minutes/);
    assert.match(saveMessage(new PlatformHttpError(429, "rate_limited", "x", { retryAfterSeconds: 20 })), /a minute/);
    assert.match(saveMessage(new PlatformHttpError(429, "rate_limited", "x")), /later/);
    assert.match(saveMessage(new PlatformHttpError(403, "forbidden", "x")), /cannot be changed/);
    assert.match(saveMessage(new PlatformHttpError(422, "bad_request", "x")), /cannot be switched off/);
    assert.match(saveMessage(new Error("boom")), /Could not save/);
  });
  test("after a save only the sent entries leave the draft; an edit made during the save stays", () => {
    const sms = toggleKey({ purpose: "task.assigned", channel: "sms" });
    const email = toggleKey({ purpose: "task.assigned", channel: "email" });
    const sent = { preferences: [{ purpose: "task.assigned", channel: "sms" as const, enabled: null }] };
    assert.deepEqual([...withoutSent(new Map([[sms, true]]), sent)], []);
    // changed again while the PUT was in flight: kept
    assert.deepEqual([...withoutSent(new Map([[sms, false], [email, true]]), sent)], [[sms, false], [email, true]]);
  });
});
