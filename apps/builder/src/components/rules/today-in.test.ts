import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { todayIn } from "./today-in.ts";

describe("[rules] todayIn", () => {
  const at = new Date("2026-10-02T20:00:00Z");
  test("uses the zone's calendar day", () => {
    assert.equal(todayIn("UTC", at), "2026-10-02");
    assert.equal(todayIn("Asia/Kolkata", at), "2026-10-03");
    assert.equal(todayIn("America/Los_Angeles", new Date("2026-10-02T03:00:00Z")), "2026-10-01");
  });
  test("a missing or invalid zone falls back to UTC", () => {
    assert.equal(todayIn(undefined, at), "2026-10-02");
    assert.equal(todayIn(null, at), "2026-10-02");
    assert.equal(todayIn("Not/AZone", at), "2026-10-02");
  });
});
