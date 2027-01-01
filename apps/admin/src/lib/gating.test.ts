import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PLATFORM_PERMISSION_KEYS,
  PLATFORM_ROLES,
  platformPermissionsFor,
  type PlatformMeDTO,
  type PlatformPermissionKey,
  type PlatformRole,
  type WorkspaceStatus,
} from "@wb/types";
import { workspaceActions, type WorkspaceAction } from "./actions.ts";
import { adminNav } from "./nav.ts";

const STATUSES: WorkspaceStatus[] = ["active", "suspended", "deleting"];
// Each action's required permission (D8 screen table).
const REQUIRES: Record<WorkspaceAction, PlatformPermissionKey> = {
  suspend: "manage_platform_workspaces",
  resume: "manage_platform_workspaces",
  quotas: "manage_platform_workspaces",
  break_glass: "request_break_glass",
  delete: "delete_workspaces",
  restore: "delete_workspaces",
};
const ALL_ACTIONS = Object.keys(REQUIRES) as WorkspaceAction[];

const meWith = (permissions: PlatformPermissionKey[], role: PlatformRole | null = "platform_viewer"): PlatformMeDTO => ({
  userId: "u1",
  role,
  permissions,
  mfa: "aal1",
});

// Every subset of the permission catalog (2^7), so a missing key can never leave an action visible.
const SUBSETS: PlatformPermissionKey[][] = Array.from({ length: 1 << PLATFORM_PERMISSION_KEYS.length }, (_, mask) =>
  PLATFORM_PERMISSION_KEYS.filter((_, i) => mask & (1 << i)),
);

describe("[platform-admin] gating: workspace actions", () => {
  test("table: every action is hidden without its permission, for every permission subset and status", () => {
    for (const perms of SUBSETS) {
      for (const status of STATUSES) {
        for (const a of workspaceActions(meWith(perms), { status })) {
          assert.ok(perms.includes(REQUIRES[a]), `${a} shown on ${status} without ${REQUIRES[a]} (have: ${perms.join(",") || "none"})`);
        }
      }
    }
  });

  test("table: every action is reachable with its permission (no dead action)", () => {
    const seen = new Set<WorkspaceAction>();
    for (const status of STATUSES) for (const a of workspaceActions(meWith([...PLATFORM_PERMISSION_KEYS]), { status })) seen.add(a);
    assert.deepEqual([...seen].sort(), [...ALL_ACTIONS].sort());
  });

  test("table: roles x statuses give no action without the role's permission; no role gives none", () => {
    for (const role of [...PLATFORM_ROLES, null] as (PlatformRole | null)[]) {
      const perms = platformPermissionsFor(role);
      for (const status of STATUSES) {
        const got = workspaceActions(meWith(perms, role), { status });
        for (const a of got) assert.ok(perms.includes(REQUIRES[a]), `${role}/${status}: ${a}`);
        if (role === null || role === "platform_viewer") assert.deepEqual(got, [], `${role}/${status}`);
      }
    }
  });

  test("a deleting workspace offers nothing but restore", () => {
    for (const perms of SUBSETS) {
      const got = workspaceActions(meWith(perms), { status: "deleting" });
      assert.deepEqual(got, perms.includes("delete_workspaces") ? ["restore"] : []);
    }
  });

  test("delete needs a suspended workspace", () => {
    const all = [...PLATFORM_PERMISSION_KEYS];
    assert.ok(!workspaceActions(meWith(all), { status: "active" }).includes("delete"));
    assert.ok(workspaceActions(meWith(all), { status: "suspended" }).includes("delete"));
  });
});

describe("[platform-admin] gating: admin nav", () => {
  test("table: nothing without view_platform, for every permission subset", () => {
    for (const perms of SUBSETS) {
      const items = adminNav(meWith(perms));
      if (!perms.includes("view_platform")) assert.deepEqual(items, [], `perms: ${perms.join(",")}`);
      else assert.ok(items.length > 0);
    }
  });

  test("table: role null hides the nav even if a view_platform key is present", () => {
    assert.deepEqual(adminNav(meWith(["view_platform"], null)), []);
    for (const role of PLATFORM_ROLES) assert.ok(adminNav(meWith(platformPermissionsFor(role), role)).length > 0);
  });

  test("the nav never exposes an action route", () => {
    for (const role of PLATFORM_ROLES) for (const i of adminNav(meWith(platformPermissionsFor(role), role))) assert.doesNotMatch(i.href, /break-glass|delete|suspend|replay|discard/);
  });
});
