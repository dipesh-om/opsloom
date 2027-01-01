import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { API_KEY_SCOPES, type ApiKeyDTO } from "@wb/types";
import { canRotate, createKeyError, expiryNote, parseExpiryDays, revokeReasonError, SCOPE_LABEL, SIGNING_LABEL, sortKeys } from "./api-keys-view.ts";

const key = (over: Partial<ApiKeyDTO>): ApiKeyDTO => ({
  id: "00000000-0000-4000-8000-000000000001", name: "k", prefix: "wb_ab12", scopes: ["rows:read"], status: "active", createdAt: "2026-01-01T00:00:00Z", createdBy: null,
  expiresAt: "2026-04-01T00:00:00Z", lastUsedAt: null, revokedAt: null, revokedReason: null, revokedBy: null, signing: "off", signingRotatedAt: null, ...over,
});
const NOW = Date.parse("2026-03-01T00:00:00Z");

describe("[builder-ui] API keys: create form", () => {
  test("a name and at least one scope are required", () => {
    assert.match(createKeyError({ name: " ", scopes: ["rows:read"], expiresInDays: 90 })!, /name/i);
    assert.match(createKeyError({ name: "n", scopes: [], expiresInDays: 90 })!, /scope/i);
    assert.equal(createKeyError({ name: "n", scopes: ["rows:read"], expiresInDays: 90 }), null);
  });
  test("a name over 80 characters and an expiry outside 1..365 days are refused", () => {
    assert.ok(createKeyError({ name: "x".repeat(81), scopes: ["rows:read"], expiresInDays: 90 }));
    assert.ok(createKeyError({ name: "n", scopes: ["rows:read"], expiresInDays: 0 }));
    assert.ok(createKeyError({ name: "n", scopes: ["rows:read"], expiresInDays: 366 }));
  });
  test("parseExpiryDays takes whole days only", () => {
    assert.equal(parseExpiryDays("30"), 30);
    assert.equal(parseExpiryDays(" 7 "), 7);
    assert.equal(parseExpiryDays("1.5"), null);
    assert.equal(parseExpiryDays(""), null);
    assert.equal(parseExpiryDays("abc"), null);
  });
  test("every scope and signing mode has a label", () => {
    for (const s of API_KEY_SCOPES) assert.ok(SCOPE_LABEL[s].length > 0);
    assert.deepEqual(Object.keys(SIGNING_LABEL).sort(), ["off", "optional", "required"]);
  });
});

describe("[builder-ui] API keys: revoke and rotate", () => {
  test("a revoke needs a reason of at most 500 characters", () => {
    assert.ok(revokeReasonError("  "));
    assert.ok(revokeReasonError("x".repeat(501)));
    assert.equal(revokeReasonError("leaked in a ticket"), null);
  });
  test("only an active key can rotate its signing secret", () => {
    assert.equal(canRotate(key({ signing: "optional" })), true);
    assert.equal(canRotate(key({ signing: "required" })), true);
    assert.equal(canRotate(key({ signing: "off" })), false); // nothing to replace
    assert.equal(canRotate(key({ status: "revoked", signing: "required" })), false);
    assert.equal(canRotate(key({ status: "expired", signing: "required" })), false);
  });
});

describe("[builder-ui] API keys: list", () => {
  test("expiry notes: days left, soon, expired, revoked", () => {
    assert.equal(expiryNote(key({ expiresAt: "2026-03-31T00:00:00Z" }), NOW), "in 30 days");
    assert.equal(expiryNote(key({ expiresAt: "2026-03-02T00:00:00Z" }), NOW), "tomorrow");
    assert.equal(expiryNote(key({ expiresAt: "2026-02-20T00:00:00Z", status: "expired" }), NOW), "expired");
    assert.equal(expiryNote(key({ status: "revoked" }), NOW), "revoked");
  });
  test("active keys first, then expired, then revoked; newest first within each", () => {
    const list = [key({ id: "r", status: "revoked", createdAt: "2026-02-01T00:00:00Z" }), key({ id: "a1", createdAt: "2026-01-01T00:00:00Z" }), key({ id: "a2", createdAt: "2026-02-01T00:00:00Z" }), key({ id: "e", status: "expired" })];
    assert.deepEqual(sortKeys(list).map((k) => k.id), ["a2", "a1", "e", "r"]);
  });
});
