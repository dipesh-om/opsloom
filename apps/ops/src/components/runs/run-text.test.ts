import assert from "node:assert/strict";
import { test } from "node:test";
import { actorText, contextValue, humanizeKey } from "./run-text.ts";

test("humanizeKey turns keys into words", () => {
  assert.equal(humanizeKey("approve_request"), "Approve request");
  assert.equal(humanizeKey("sendToReview"), "Send to review");
  assert.equal(humanizeKey("on-hold"), "On hold");
});

test("actorText never shows an id or an enum", () => {
  assert.equal(actorText("user", "Alice Chen"), "Alice Chen");
  assert.equal(actorText("user", undefined), "Someone");
  assert.equal(actorText("system", undefined), "System");
  assert.equal(actorText("inflow", undefined), "Inflow");
});

test("contextValue formats scalars, locations and arrays", () => {
  assert.deepEqual(contextValue(null), { text: "—" });
  assert.deepEqual(contextValue(true), { text: "Yes" });
  assert.deepEqual(contextValue(42), { text: "42" });
  assert.deepEqual(contextValue({ lat: 12.97194, lng: 77.5937 }), { text: "12.97194, 77.59370", href: "https://www.google.com/maps?q=12.971940,77.593700" });
  assert.deepEqual(contextValue(["a", 2]), { text: "a, 2" });
  assert.equal(contextValue({ a: { b: 1 } }).text, '{"a":{"b":1}}');
});

test("contextValue caps long text and handles odd values", () => {
  assert.equal(contextValue("x".repeat(900)).text.length, 501);
  assert.equal(contextValue([]).text, "—");
  assert.equal(contextValue(Number.NaN).text, "NaN");
  assert.equal(contextValue({ latitude: 1, longitude: 2 }).text, "1.00000, 2.00000");
  assert.equal(actorText("robot", undefined), "Robot");
});
