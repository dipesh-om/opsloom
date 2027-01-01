import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, ERROR_CODES, type ErrorCode } from "@wb/types";
import { describePlatformError, errorMessage, PLATFORM_ERROR_CODES } from "./errors.ts";

describe("[platform-admin] platform errors", () => {
  test("every code is a real catalog code with a non-empty message", () => {
    for (const code of PLATFORM_ERROR_CODES) {
      assert.ok(code in ERROR_CODES, code);
      assert.ok(describePlatformError(code).length > 10, code);
    }
  });
  test("covers the 02 section 12.5 platform codes", () => {
    for (const code of [
      "not_platform_member", "mfa_required", "missing_permission", "last_platform_owner", "invalid_workspace_transition",
      "workspace_not_suspended", "purge_started", "confirmation_mismatch", "grant_active", "workspace_deleting",
      "break_glass_expired", "not_pending", "job_not_retryable", "not_found", "validation_failed", "rate_limited",
      "unauthenticated", "internal", "ddl_lock_timeout",
    ] as ErrorCode[]) assert.ok(PLATFORM_ERROR_CODES.includes(code), code);
  });
  test("an unknown code falls back to a generic message", () => {
    assert.match(describePlatformError("nope"), /went wrong/i);
  });
  test("errorMessage reads PlatformHttpError codes, other errors fall back", () => {
    assert.equal(errorMessage(new PlatformHttpError(409, "last_platform_owner", "x")), describePlatformError("last_platform_owner"));
    assert.match(errorMessage(new Error("boom")), /boom/);
    assert.match(errorMessage(42), /went wrong/i);
  });
});
