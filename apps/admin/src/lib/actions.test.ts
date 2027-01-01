import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { platformPermissionsFor, type PlatformMeDTO, type PlatformRole, type WorkspaceStatus } from "@wb/types";
import { workspaceActions } from "./actions.ts";

const me = (role: PlatformRole | null): PlatformMeDTO => ({
  userId: "u1",
  role,
  permissions: platformPermissionsFor(role),
  mfa: "aal1",
});
const ws = (status: WorkspaceStatus) => ({ status });

describe("[platform-admin] workspace actions", () => {
  test("admin on active: suspend, quotas, break-glass; no delete", () =>
    assert.deepEqual(workspaceActions(me("platform_admin"), ws("active")), ["suspend", "quotas", "break_glass"]));
  test("owner on suspended: resume, quotas, break-glass, delete", () =>
    assert.deepEqual(workspaceActions(me("platform_owner"), ws("suspended")), ["resume", "quotas", "break_glass", "delete"]));
  test("owner on deleting: restore only", () =>
    assert.deepEqual(workspaceActions(me("platform_owner"), ws("deleting")), ["restore"]));
  test("viewer: none", () => assert.deepEqual(workspaceActions(me("platform_viewer"), ws("active")), []));
  test("owner on active: no delete (a workspace must be suspended first)", () =>
    assert.deepEqual(workspaceActions(me("platform_owner"), ws("active")), ["suspend", "quotas", "break_glass"]));
  test("admin on deleting: nothing (restore needs delete_workspaces)", () =>
    assert.deepEqual(workspaceActions(me("platform_admin"), ws("deleting")), []));
  test("driven by permission keys, not by the role name", () => {
    const only = (...permissions: PlatformMeDTO["permissions"]): PlatformMeDTO => ({ ...me("platform_viewer"), permissions });
    assert.deepEqual(workspaceActions(only("view_platform", "request_break_glass"), ws("active")), ["break_glass"]);
    assert.deepEqual(workspaceActions(only("view_platform", "manage_platform_workspaces"), ws("suspended")), ["resume", "quotas"]);
  });
  test("no role: none", () => assert.deepEqual(workspaceActions(me(null), ws("active")), []));
});
