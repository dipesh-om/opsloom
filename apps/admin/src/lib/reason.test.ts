import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canConfirm } from "./reason.ts";

describe("[platform-admin] reason confirm", () => {
  test("needs a reason of at least 10 characters (trimmed)", () => {
    assert.equal(canConfirm("too short", ""), false);
    assert.equal(canConfirm("          x", ""), false);
    assert.equal(canConfirm("long enough reason", ""), true);
  });
  test("typed confirmation must match exactly when required", () => {
    assert.equal(canConfirm("long enough reason", "acme", "acme-co"), false);
    assert.equal(canConfirm("long enough reason", "ACME-CO", "acme-co"), false);
    assert.equal(canConfirm("long enough reason", "acme-co", "acme-co"), true);
    assert.equal(canConfirm("short", "acme-co", "acme-co"), false);
  });
});
