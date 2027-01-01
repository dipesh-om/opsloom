import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { BaseRole, MemberDTO, MeDTO, PermissionKey, RoleDTO } from "@wb/types";
import { grantableRoles, inviteBaseRoles, memberActions, pruneRoleKeys } from "./member-rules.ts";

const me = (role: BaseRole, permissions: PermissionKey[] = []): MeDTO => ({
  workspaceId: "w",
  userId: "me",
  role,
  roles: [role],
  permissions,
  attributes: {},
});
const member = (role: BaseRole, status: MemberDTO["status"] = "active"): MemberDTO => ({
  userId: "other",
  email: "o@example.com",
  fullName: "Other",
  avatarUrl: null,
  role,
  roleKeys: [],
  attributes: {},
  status,
  joinedAt: "2026-01-01T00:00:00Z",
});
const NONE = { editRoles: false, editAdmin: false, suspend: false, remove: false, transfer: false };

describe("[builder-ui] member action rules", () => {
  test("the owner row is protected from everyone", () => {
    assert.deepEqual(memberActions(me("admin", ["manage_members"]), member("owner")), NONE);
    assert.deepEqual(memberActions(me("member", ["manage_members"]), member("owner")), NONE);
  });

  test("only the owner changes admins and transfers ownership", () => {
    assert.equal(memberActions(me("admin"), member("admin")).editAdmin, false);
    assert.equal(memberActions(me("admin"), member("admin")).editRoles, false);
    assert.equal(memberActions(me("admin"), member("admin")).remove, false);
    assert.equal(memberActions(me("owner"), member("admin")).editAdmin, true);
    assert.equal(memberActions(me("owner"), member("admin")).editRoles, true);
    assert.equal(memberActions(me("owner"), member("member", "active")).transfer, true);
    assert.equal(memberActions(me("owner"), member("member", "suspended")).transfer, false);
    assert.equal(memberActions(me("admin"), member("member")).transfer, false);
    assert.equal(memberActions(me("member", ["manage_members"]), member("member")).transfer, false);
  });

  test("a manage_members holder cannot edit or suspend themselves, but may leave", () => {
    const m = me("member", ["manage_members"]);
    const self = { ...member("member"), userId: m.userId };
    assert.deepEqual(memberActions(m, self), { ...NONE, remove: true });
  });

  test("an admin edits and suspends plain members; a member without manage_members can do nothing", () => {
    assert.deepEqual(memberActions(me("admin"), member("member")), { editRoles: true, editAdmin: false, suspend: true, remove: true, transfer: false });
    assert.deepEqual(memberActions(me("member", ["invite_members"]), member("member")), NONE);
  });

  test("the owner cannot leave, and cannot edit themselves", () => {
    const o = me("owner");
    assert.deepEqual(memberActions(o, { ...member("owner"), userId: o.userId }), NONE);
  });

  test("a manage_members holder can suspend a suspended member (to reactivate)", () => {
    assert.equal(memberActions(me("member", ["manage_members"]), member("member", "suspended")).suspend, true);
  });
});

const role = (key: string, permissions: PermissionKey[], isSystem = false): RoleDTO => ({ key, name: key, description: "", permissions, isSystem, position: 0 });

describe("[builder-ui] grantable roles", () => {
  const roles = [role("owner", [], true), role("ops", ["manage_forms"]), role("finance", ["manage_forms", "manage_roles"])];
  test("owners and admins may hand out any custom role; system roles are never offered", () => {
    assert.deepEqual(grantableRoles(roles, me("admin")).map((r) => r.key), ["ops", "finance"]);
    assert.deepEqual(grantableRoles(roles, me("owner")).map((r) => r.key), ["ops", "finance"]);
  });
  test("others only roles whose permissions they hold; assigned ones stay visible", () => {
    const m = me("member", ["manage_forms", "manage_members"]);
    assert.deepEqual(grantableRoles(roles, m).map((r) => r.key), ["ops"]);
    assert.deepEqual(grantableRoles(roles, m, ["finance"]).map((r) => r.key), ["ops", "finance"]);
  });
});

describe("[builder-ui] invite base roles", () => {
  test("admins and owners may invite admins; others only members", () => {
    assert.deepEqual(inviteBaseRoles(me("owner")), ["member", "admin"]);
    assert.deepEqual(inviteBaseRoles(me("admin")), ["member", "admin"]);
    assert.deepEqual(inviteBaseRoles(me("member", ["invite_members"])), ["member"]);
  });
});

describe("[builder-ui] pruneRoleKeys", () => {
  test("drops keys that are no longer grantable", () => assert.deepEqual(pruneRoleKeys(["a", "b", "c"], [{ key: "b" }, { key: "c" }]), ["b", "c"]));
});
