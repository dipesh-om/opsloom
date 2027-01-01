import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PLATFORM_PERMISSION_KEYS, type PlatformMeDTO, type PlatformPermissionKey } from "@wb/types";
import { canCreateWorkspace, createWorkspace, validateCreateWorkspace } from "./create-workspace.ts";

const me = (permissions: PlatformPermissionKey[], mfa: "aal1" | "aal2" = "aal2"): PlatformMeDTO => ({ userId: "u1", role: "platform_admin", permissions, mfa });

type Call = { method: string; path: string; body: unknown };
/** A fake client: records the calls, answers from `answers` by "METHOD path", throws what `fail` names. */
function fake(fail: Record<string, Error> = {}) {
  const calls: Call[] = [];
  const answer = (method: string) => async (path: string, body?: unknown) => {
    calls.push({ method, path, body });
    const f = fail[`${method} ${path}`];
    if (f) throw f;
    return method === "POST" && path === "/v1/workspaces" ? { id: "ws-1", slug: "acme-2", name: "Acme" } : { ok: true };
  };
  return { calls, client: { post: answer("POST"), patch: answer("PATCH") } as never };
}

describe("[platform-admin] create workspace: gating", () => {
  test("needs manage_platform_workspaces AND a second factor, for every permission subset", () => {
    for (let mask = 0; mask < 1 << PLATFORM_PERMISSION_KEYS.length; mask++) {
      const perms = PLATFORM_PERMISSION_KEYS.filter((_, i) => mask & (1 << i));
      for (const mfa of ["aal1", "aal2"] as const) {
        assert.equal(canCreateWorkspace(me(perms, mfa)), perms.includes("manage_platform_workspaces") && mfa === "aal2", `${perms.join(",")} ${mfa}`);
      }
    }
  });
});

describe("[platform-admin] create workspace: validation", () => {
  const ok = { name: "Acme Foods", slug: "acme-foods", ownerEmail: "owner@acme.example" };
  test("a complete form has no errors; the slug may be left empty (the server picks one)", () => {
    assert.deepEqual(validateCreateWorkspace(ok), {});
    assert.deepEqual(validateCreateWorkspace({ ...ok, slug: "" }), {});
  });
  test("name: required, at most 80 characters", () => {
    assert.ok(validateCreateWorkspace({ ...ok, name: "  " }).name);
    assert.ok(validateCreateWorkspace({ ...ok, name: "x".repeat(81) }).name);
    assert.equal(validateCreateWorkspace({ ...ok, name: "x".repeat(80) }).name, undefined);
  });
  test("slug: 1-48 of a-z 0-9 -, no edge dashes, never UUID-shaped", () => {
    for (const bad of ["Acme", "a_b", "-a", "a-", "x".repeat(49), "01234567-89ab-cdef-0123-456789abcdef"]) assert.ok(validateCreateWorkspace({ ...ok, slug: bad }).slug, bad);
    for (const good of ["a", "acme-foods-2", "x".repeat(48)]) assert.equal(validateCreateWorkspace({ ...ok, slug: good }).slug, undefined, good);
  });
  test("owner email is required and must be an email (no workspace without an owner to hand it to)", () => {
    for (const bad of ["", "owner", "a@b", "a b@c.example"]) assert.ok(validateCreateWorkspace({ ...ok, ownerEmail: bad }).ownerEmail, bad);
  });
});

describe("[platform-admin] create workspace: the three server calls", () => {
  const form = { name: " Acme ", slug: " acme-foods ", ownerEmail: " Owner@Acme.example " };
  test("creates, sets the slug, then invites the owner as admin, in that order, with trimmed values", async () => {
    const { calls, client } = fake();
    const r = await createWorkspace(client, form);
    assert.deepEqual(calls, [
      { method: "POST", path: "/v1/workspaces", body: { name: "Acme" } },
      { method: "PATCH", path: "/v1/workspaces/ws-1", body: { slug: "acme-foods" } },
      { method: "POST", path: "/v1/workspaces/ws-1/invitations", body: { emails: ["owner@acme.example"], role: "admin", roleKeys: [], attributes: {} } },
    ]);
    assert.deepEqual(r, { workspaceId: "ws-1", slug: "acme-foods", name: "Acme", slugSet: true, invited: true, errors: [] });
  });
  test("no slug given: no PATCH, the slug the server chose is reported", async () => {
    const { calls, client } = fake();
    const r = await createWorkspace(client, { ...form, slug: "" });
    assert.deepEqual(calls.map((c) => c.method + " " + c.path), ["POST /v1/workspaces", "POST /v1/workspaces/ws-1/invitations"]);
    assert.equal(r.slug, "acme-2");
  });
  test("an invalid form makes no call at all", async () => {
    const { calls, client } = fake();
    await assert.rejects(createWorkspace(client, { ...form, ownerEmail: "nope" }));
    assert.equal(calls.length, 0);
  });
  test("the create fails: nothing else is called and the error propagates", async () => {
    const boom = new Error("boom");
    const { calls, client } = fake({ "POST /v1/workspaces": boom });
    await assert.rejects(createWorkspace(client, form), boom);
    assert.equal(calls.length, 1);
  });
  test("the slug is taken: the workspace exists, the invite is still sent, and the slug failure is reported", async () => {
    const { calls, client } = fake({ "PATCH /v1/workspaces/ws-1": new Error("slug_taken") });
    const r = await createWorkspace(client, form);
    assert.equal(calls.length, 3);
    assert.equal(r.slugSet, false);
    assert.equal(r.invited, true);
    assert.equal(r.slug, "acme-2");
    assert.deepEqual(r.errors.map((e) => e.step), ["slug"]);
  });
  test("the invite fails: the workspace is kept and the failure is reported (no second create on retry: the caller gets the id)", async () => {
    const { client } = fake({ "POST /v1/workspaces/ws-1/invitations": new Error("rate_limited") });
    const r = await createWorkspace(client, form);
    assert.equal(r.workspaceId, "ws-1");
    assert.equal(r.invited, false);
    assert.deepEqual(r.errors.map((e) => e.step), ["invite"]);
  });
});
