import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { failureText } from "./failure-text.ts";

describe("[inflow] failure text of an upload, check or import", () => {
  test("a refusal from the server shows the server's own sentence", () => {
    const e = new PlatformHttpError(403, "forbidden", "You need edit on every column this import fills; Amount is read-only for you.");
    assert.equal(failureText(e), "You need edit on every column this import fills; Amount is read-only for you.");
  });

  test("a long server message is cut short", () => {
    const text = failureText(new PlatformHttpError(400, "validation_failed", "x".repeat(900)));
    assert.equal(text.length, 301);
    assert.ok(text.endsWith("…"));
  });

  test("an empty message or something that is not a platform error gets a plain fallback, never the raw value", () => {
    assert.equal(failureText(new PlatformHttpError(500, "internal", "")), "Something went wrong. Try again.");
    assert.equal(failureText(new TypeError("Failed to fetch")), "Something went wrong. Try again.");
    assert.equal(failureText({ secret: "token" }), "Something went wrong. Try again.");
  });
});
