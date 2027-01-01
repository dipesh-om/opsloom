import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { platformPermissionsFor, type PlatformMeDTO, type PlatformRole } from "@wb/types";
import { adminNav } from "./nav.ts";

const me = (role: PlatformRole | null): PlatformMeDTO => ({
  userId: "u1",
  role,
  permissions: platformPermissionsFor(role),
  mfa: "aal1",
});

const VIEWER_KEYS = ["overview", "workspaces", "jobs", "system", "db-roles", "limits", "access-grants", "members", "audit"];

describe("[platform-admin] admin nav", () => {
  test("viewer sees read screens only", () => {
    assert.deepEqual(adminNav(me("platform_viewer")).map((i) => i.key), VIEWER_KEYS);
  });
  test("no role → no nav (the app redirects to /no-access)", () => {
    assert.deepEqual(adminNav(me(null)), []);
  });
  test("admin and owner see every screen, db-roles and limits included", () => {
    for (const role of ["platform_admin", "platform_owner"] as const) {
      assert.deepEqual(adminNav(me(role)).map((i) => i.key), VIEWER_KEYS);
    }
  });
  test("every item has a title and an absolute path", () => {
    for (const i of adminNav(me("platform_owner"))) {
      assert.ok(i.title.length > 0);
      assert.ok(i.href.startsWith("/"));
    }
  });
  test("a role with no view_platform permission sees nothing", () => {
    assert.deepEqual(adminNav({ ...me("platform_viewer"), permissions: [] }), []);
  });
});
