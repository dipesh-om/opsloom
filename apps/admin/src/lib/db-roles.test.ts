import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { canManageDbRoles, isAuthStop, dbRoleActions, dbRoleFilterToQuery, dbRoleTone, problemText, summarizeCheckAll } from "./db-roles.ts";

describe("[platform-admin] db-roles helpers", () => {
  test("manage gate is manage_db_roles only", () => {
    assert.equal(canManageDbRoles({ permissions: ["view_platform"] }), false);
    assert.equal(canManageDbRoles({ permissions: ["view_platform", "manage_db_roles"] }), true);
  });
  test("filter: 'all' sends nothing, the rest are sent as the status", () => {
    assert.deepEqual(dbRoleFilterToQuery("all"), {});
    assert.deepEqual(dbRoleFilterToQuery("unhealthy"), { status: "unhealthy" });
    assert.deepEqual(dbRoleFilterToQuery("drifted"), { status: "drifted" });
  });
  test("actions by state: check always, resync only for a role that exists, recreate only for a missing one", () => {
    assert.deepEqual(dbRoleActions("healthy"), ["check"]);
    assert.deepEqual(dbRoleActions("unknown"), ["check"]);
    assert.deepEqual(dbRoleActions("drifted"), ["check", "resync"]);
    assert.deepEqual(dbRoleActions("error"), ["check", "resync"]);
    assert.deepEqual(dbRoleActions("missing_role"), ["check", "recreate"]);
  });
  test("tone: healthy is success, drift warns, missing and error are danger", () => {
    assert.equal(dbRoleTone("healthy"), "success");
    assert.equal(dbRoleTone("drifted"), "warning");
    assert.equal(dbRoleTone("missing_role"), "danger");
    assert.equal(dbRoleTone("error"), "danger");
    assert.equal(dbRoleTone("unknown"), "neutral");
  });
  test("problem text names the object and what differs", () => {
    assert.equal(problemText({ kind: "table_not_granted", object: "t1", expected: "SELECT", actual: "none" }), "Table not granted: t1 (expected SELECT, found none)");
    assert.equal(problemText({ kind: "role_missing", object: "wb_x", expected: "exists", actual: "missing" }), "Role missing: wb_x (expected exists, found missing)");
  });
  test("check-all summary counts outcomes and keeps the failures", () => {
    const s = summarizeCheckAll([
      { slug: "a", status: "healthy" },
      { slug: "b", status: "drifted" },
      { slug: "c", error: "Too many requests." },
    ]);
    assert.deepEqual(s, { checked: 2, healthy: 1, unhealthy: 1, failed: [{ slug: "c", error: "Too many requests." }], notRun: 0 });
    assert.equal(summarizeCheckAll([]).checked, 0);
  });
  test("a run that stopped early reports how many roles never ran", () => {
    assert.equal(summarizeCheckAll([{ slug: "a", status: "healthy" }], 5).notRun, 4);
  });
  test("401 and 403 stop a run; other errors do not", () => {
    assert.equal(isAuthStop(new PlatformHttpError(401, "unauthenticated", "x")), true);
    assert.equal(isAuthStop(new PlatformHttpError(403, "missing_permission", "x")), true);
    assert.equal(isAuthStop(new PlatformHttpError(429, "rate_limited", "x")), false);
    assert.equal(isAuthStop(new Error("boom")), false);
    assert.equal(isAuthStop(null), false);
  });
});
