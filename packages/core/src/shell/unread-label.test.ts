import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bellCount, bellLabel } from "./unread-label.ts";

describe("[platform] notifications bell label", () => {
  test("names the unread count in the accessible name", () => {
    assert.equal(bellLabel(0), "Notifications");
    assert.equal(bellLabel(3), "Notifications, 3 unread");
  });
  test("caps the visible count at 99+", () => {
    assert.equal(bellCount(7), "7");
    assert.equal(bellCount(99), "99");
    assert.equal(bellCount(100), "99+");
  });
});
