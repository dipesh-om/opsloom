import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { describeDevice, deviceDetail, eventLabel, revokedMessage, sessionsMessage } from "./sessions.ts";

describe("[security] sessions list helpers (SP1-01)", () => {
  test("a user agent becomes browser on system, never the raw text", () => {
    assert.equal(describeDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36"), "Chrome on Windows");
    assert.equal(describeDevice("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0"), "Edge on Windows");
    assert.equal(describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"), "Safari on iOS");
    assert.equal(describeDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Gecko/20100101 Firefox/121.0"), "Firefox on macOS");
    assert.equal(describeDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36"), "Chrome on Android");
    assert.equal(describeDevice("curl/8.4.0"), "Command line");
    assert.equal(describeDevice(null), "Unknown device");
    assert.equal(describeDevice("   "), "Unknown device");
    assert.equal(describeDevice("<script>alert(1)</script>"), "Unknown device");
  });
  test("event kinds read plainly; an unknown kind is generic", () => {
    assert.equal(eventLabel("mfa_enabled"), "Two-step verification turned on");
    assert.equal(eventLabel("something_new"), "Security event");
  });
  test("errors: mfa_required asks for a sign-in with a code, 404 means already gone, 429 waits", () => {
    assert.equal(sessionsMessage(new PlatformHttpError(403, "mfa_required", "x")).needsCode, true);
    assert.equal(sessionsMessage(new PlatformHttpError(404, "not_found", "x")).gone, true);
    assert.match(sessionsMessage(new PlatformHttpError(429, "rate_limited", "x")).message, /wait a minute/i);
    assert.equal(sessionsMessage(new Error("boom")).message, "Something went wrong. Try again.");
  });
  test("revoke-others says how many", () => {
    assert.equal(revokedMessage(0), "No other devices were signed in.");
    assert.equal(revokedMessage(1), "Signed out 1 other device.");
    assert.equal(revokedMessage(3), "Signed out 3 other devices.");
  });
  test("a 401 means signed out; identical devices differ by last active and IP", () => {
    assert.equal(sessionsMessage(new PlatformHttpError(401, "unauthenticated", "x")).signedOut, true);
    const ua = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
    const now = Date.parse("2026-10-13T12:00:00Z");
    assert.equal(deviceDetail(ua, "2026-10-13T11:55:00Z", "10.0.0.1", now), "Chrome on Windows (last active 5m ago, 10.0.0.1)");
    assert.equal(deviceDetail(ua, "2026-10-13T09:00:00Z", null, now), "Chrome on Windows (last active 3h ago)");
  });
});
