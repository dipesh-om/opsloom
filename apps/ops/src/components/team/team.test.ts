import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MemberDTO } from "@wb/types";
import { allowedMemberValues, canOpenTeam, teamOf, visibleMembers, withAttribute } from "./team.ts";

const m = (userId: string, reportsTo?: string, over: Partial<MemberDTO> = {}): MemberDTO => ({
  userId,
  email: `${userId}@x.test`,
  fullName: userId.toUpperCase(),
  avatarUrl: null,
  role: "member",
  roleKeys: [],
  attributes: reportsTo ? { reports_to: reportsTo } : {},
  status: "active",
  joinedAt: "2026-01-01T00:00:00Z",
  ...over,
});

// a <- b <- c, a <- d ; e stands apart, f reports to e
const members = [m("a"), m("b", "a"), m("c", "b"), m("d", "a"), m("e"), m("f", "e")];

describe("[ops-ui] team derivation (CE-A5 UI)", () => {
  test("team is the whole line below the caller, never the caller", () => {
    assert.deepEqual([...teamOf(members, "a", "reports_to")].sort(), ["b", "c", "d"]);
    assert.deepEqual([...teamOf(members, "b", "reports_to")], ["c"]);
    assert.equal(teamOf(members, "c", "reports_to").size, 0);
  });

  test("a loop does not run forever and excludes the caller", () => {
    const loop = [m("a", "c"), m("b", "a"), m("c", "b")];
    assert.deepEqual([...teamOf(loop, "a", "reports_to")].sort(), ["b", "c"]);
  });

  test("suspended members are not in the team (the server counts active only)", () => {
    const ms = [m("a"), m("b", "a", { status: "suspended" }), m("c", "b")];
    assert.equal(teamOf(ms, "a", "reports_to").size, 0);
  });

  test("ids compare case-insensitively", () => {
    const ms = [m("A1"), m("b", "a1")];
    assert.deepEqual([...teamOf(ms, "A1", "reports_to")], ["b"]);
  });

  test("non-admins see themselves and their team; admins see everyone", () => {
    assert.deepEqual(visibleMembers(members, { userId: "b", admin: false }, "reports_to").map((x) => x.userId), ["b", "c"]);
    assert.equal(visibleMembers(members, { userId: "x", admin: true }, "reports_to").length, 6);
  });

  test("a non-admin with no member attribute defined sees only themselves", () => {
    assert.deepEqual(visibleMembers(members, { userId: "b", admin: false }, null).map((x) => x.userId), ["b"]);
  });

  test("picker values: the caller and the team for a delegate, everyone active for an admin (target and its subtree left out)", () => {
    assert.deepEqual(allowedMemberValues(members, { userId: "a", admin: false }, "reports_to", "b").map((x) => x.userId), ["a", "d"]);
    assert.deepEqual(allowedMemberValues(members, { userId: "a", admin: true }, "reports_to", "b").map((x) => x.userId).sort(), ["a", "d", "e", "f"]);
  });

  test("picker values exclude the member being edited and their own subtree (loop)", () => {
    const ids = allowedMemberValues(members, { userId: "a", admin: false }, "reports_to", "b").map((x) => x.userId);
    assert.ok(!ids.includes("b") && !ids.includes("c"));
  });

  test("withAttribute replaces the whole attribute object, setting or clearing one key", () => {
    const t = m("b", "a", { attributes: { reports_to: "a", region: "N" } });
    assert.deepEqual(withAttribute(t, "reports_to", "d"), { reports_to: "d", region: "N" });
    assert.deepEqual(withAttribute(t, "reports_to", null), { region: "N" });
  });

  test("Team is offered only with manage_members or invite_members (owners and admins always)", () => {
    assert.equal(canOpenTeam({ role: "member", permissions: [] }), false);
    assert.equal(canOpenTeam({ role: "member", permissions: ["manage_members"] }), true);
    assert.equal(canOpenTeam({ role: "member", permissions: ["invite_members"] }), true);
    assert.equal(canOpenTeam({ role: "admin", permissions: [] }), true);
  });
});
