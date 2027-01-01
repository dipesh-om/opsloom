import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { captureFailureMessage, captureLocation, manualLocation, type GeolocationLike } from "./location-capture.ts";

const geo = (answer: { ok: true; lat: number; lng: number; accuracy: number; timestamp: number } | { ok: false; code: number }): GeolocationLike => ({
  getCurrentPosition(success, error) {
    if (answer.ok) success({ coords: { latitude: answer.lat, longitude: answer.lng, accuracy: answer.accuracy }, timestamp: answer.timestamp });
    else error({ code: answer.code });
  },
});

describe("[ops-ui] location capture", () => {
  test("a fix becomes a value with its accuracy and capture time", async () => {
    const r = await captureLocation(geo({ ok: true, lat: 12.971599, lng: 77.594566, accuracy: 14.64, timestamp: Date.UTC(2026, 9, 12, 5, 30) }));
    assert.deepEqual(r, { ok: true, value: { lat: 12.971599, lng: 77.594566, accuracy: 14.6, captured_at: "2026-10-12T05:30:00.000Z" } });
  });
  test("permission denied, unavailable and timeout are told apart", async () => {
    assert.deepEqual(await captureLocation(geo({ ok: false, code: 1 })), { ok: false, reason: "denied" });
    assert.deepEqual(await captureLocation(geo({ ok: false, code: 2 })), { ok: false, reason: "unavailable" });
    assert.deepEqual(await captureLocation(geo({ ok: false, code: 3 })), { ok: false, reason: "timeout" });
  });
  test("no geolocation object, or one that throws, is unsupported", async () => {
    assert.deepEqual(await captureLocation(undefined), { ok: false, reason: "unsupported" });
    assert.deepEqual(await captureLocation({ getCurrentPosition: () => { throw new Error("blocked by policy"); } }), { ok: false, reason: "unsupported" });
  });
  test("an impossible fix from the device is unavailable, not stored", async () => {
    assert.deepEqual(await captureLocation(geo({ ok: true, lat: 123, lng: 0, accuracy: 5, timestamp: 1 })), { ok: false, reason: "unavailable" });
  });
  test("every failure tells the person that typing the position is the way on (except unsupported, which says so)", () => {
    for (const reason of ["denied", "timeout", "unavailable", "unsupported"] as const) assert.match(captureFailureMessage(reason), /by hand/);
    assert.match(captureFailureMessage("denied"), /browser settings/);
  });
  test("hand-typed coordinates carry no accuracy and the time they were typed", () => {
    const now = new Date("2026-10-12T00:00:00Z");
    assert.deepEqual(manualLocation("12.9716", "77.5946", now), { ok: true, value: { lat: 12.9716, lng: 77.5946, accuracy: null, captured_at: "2026-10-12T00:00:00.000Z" } });
    assert.deepEqual(manualLocation("-33.8688, 151.2093", "", now), { ok: true, value: { lat: -33.8688, lng: 151.2093, accuracy: null, captured_at: "2026-10-12T00:00:00.000Z" } });
  });
  test("hand-typed coordinates out of range or not numbers are refused with a message", () => {
    assert.deepEqual(manualLocation("91", "10"), { ok: false, message: "Latitude must be between -90 and 90" });
    assert.deepEqual(manualLocation("10", "181"), { ok: false, message: "Longitude must be between -180 and 180" });
    assert.equal(manualLocation("abc", "10").ok, false);
    assert.equal(manualLocation("", "").ok, false);
    assert.equal(manualLocation("1e2", "10").ok, false);
  });
  test("typing a real fix's own coordinates back keeps its accuracy and time; changing one makes it hand-entered", () => {
    const fix = { lat: 12.9715987, lng: 77.5945627, accuracy: 14.6, captured_at: "2026-10-13T10:00:00.000Z" };
    const now = new Date("2026-10-12T00:00:00Z");
    assert.deepEqual(manualLocation("12.9715987", "77.5945627", now, fix), { ok: true, value: fix });
    assert.deepEqual(manualLocation("12.9715988", "77.5945627", now, fix), { ok: true, value: { lat: 12.9715988, lng: 77.5945627, accuracy: null, captured_at: "2026-10-12T00:00:00.000Z" } });
  });
});
