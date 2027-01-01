import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canManageJobs, canRevokeGrant, chunk, dlqFiltersToQuery, hiddenColumnsLabel, isRetryable, jobFiltersToQuery, validDuration } from "./jobs.ts";

describe("[platform-admin] jobs helpers", () => {
  test("filters become a query without blanks or 'all'", () => {
    assert.deepEqual(jobFiltersToQuery({ workspace: " ", status: "all", queue: "all", kind: "" }), {});
    assert.deepEqual(jobFiltersToQuery({ workspace: " 0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b ", status: "dead", queue: "wb_jobs", kind: " sync " }), {
      workspace: "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b", status: "dead", queue: "wb_jobs", kind: "sync",
    });
    assert.deepEqual(dlqFiltersToQuery({ workspace: " " }), {});
    assert.deepEqual(dlqFiltersToQuery({ workspace: "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b" }), { workspace: "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b" });
  });
  test("manage gate and retryable states", () => {
    assert.equal(canManageJobs({ permissions: ["view_platform"] }), false);
    assert.equal(canManageJobs({ permissions: ["view_platform", "manage_platform_jobs"] }), true);
    assert.equal(isRetryable({ status: "dead" }), true);
    assert.equal(isRetryable({ status: "failed" }), true);
    assert.equal(isRetryable({ status: "pending" }), false);
    assert.equal(isRetryable({ status: "done" }), false);
  });
  test("chunk splits at 100", () => {
    const ids = Array.from({ length: 205 }, (_, i) => String(i));
    assert.deepEqual(chunk(ids).map((c) => c.length), [100, 100, 5]);
    assert.deepEqual(chunk([]), []);
  });
  test("revoke: holder or request_break_glass, active only", () => {
    const viewer = { userId: "v", permissions: ["view_platform" as const] };
    const admin = { userId: "a", permissions: ["view_platform" as const, "request_break_glass" as const] };
    assert.equal(canRevokeGrant(viewer, { userId: "v", state: "active" }), true);
    assert.equal(canRevokeGrant(viewer, { userId: "a", state: "active" }), false);
    assert.equal(canRevokeGrant(admin, { userId: "v", state: "active" }), true);
    assert.equal(canRevokeGrant(admin, { userId: "a", state: "revoked" }), false);
    assert.equal(canRevokeGrant(admin, { userId: "a", state: "expired" }), false);
  });
  test("hidden column labels and duration validation", () => {
    assert.equal(hiddenColumnsLabel("pending"), "Requested");
    assert.equal(hiddenColumnsLabel("zzz"), "zzz");
    assert.equal(validDuration("15"), true);
    assert.equal(validDuration("240"), true);
    assert.equal(validDuration("14"), false);
    assert.equal(validDuration("241"), false);
    assert.equal(validDuration("30.5"), false);
    assert.equal(validDuration(""), false);
  });
});

describe('[platform-admin] jobs helpers: partial ids', () => {
  test('a half-typed workspace id is not sent', () => {
    assert.deepEqual(jobFiltersToQuery({ workspace: "0190a1b2", status: "all", queue: "all", kind: "" }), {});
    assert.deepEqual(dlqFiltersToQuery({ workspace: "0190a1b2" }), {});
  });
});
