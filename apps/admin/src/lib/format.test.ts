import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatAge, formatCount, formatDateTime, formatRelative, formatUsage, usageRatio } from "./format.ts";

describe("[platform-admin] format", () => {
  test("formatCount groups thousands", () => {
    assert.equal(formatCount(0), "0");
    assert.equal(formatCount(1234567), "1,234,567");
  });
  test("formatUsage shows used / limit and the unlimited zero", () => {
    assert.equal(formatUsage(1200, 50000), "1,200 / 50,000");
    assert.equal(formatUsage(5, 0), "5 / unlimited");
  });
  test("usageRatio is 0..1+, null when unlimited", () => {
    assert.equal(usageRatio(25, 100), 0.25);
    assert.equal(usageRatio(150, 100), 1.5);
    assert.equal(usageRatio(5, 0), null);
  });
  test("formatAge turns seconds into the largest unit", () => {
    assert.equal(formatAge(null), "-");
    assert.equal(formatAge(45), "45s");
    assert.equal(formatAge(125), "2m");
    assert.equal(formatAge(7300), "2h");
    assert.equal(formatAge(200000), "2d");
  });
  test("formatRelative is relative to an injected now, past and future", () => {
    const now = new Date("2026-10-04T12:00:00Z");
    assert.equal(formatRelative("2026-10-04T11:59:40Z", now), "just now");
    assert.equal(formatRelative("2026-10-04T11:30:00Z", now), "30m ago");
    assert.equal(formatRelative("2026-10-04T14:00:00Z", now), "in 2h");
    assert.equal(formatRelative("2026-10-01T12:00:00Z", now), "3d ago");
    assert.equal(formatRelative(null, now), "-");
  });
  test("formatDateTime is UTC and stable", () => {
    assert.equal(formatDateTime("2026-10-04T09:05:00Z"), "2026-10-04 09:05 UTC");
    assert.equal(formatDateTime(null), "-");
    assert.equal(formatDateTime("not a date"), "not a date");
  });
});
