import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AccessGrantDTO, MeDTO } from "@wb/types";
import { canRevokeGrant, hiddenColumnActions, orderGrants } from "./platform-access-rules.ts";

const me = (p: Partial<MeDTO>): MeDTO => ({ workspaceId: "w", userId: "u", role: "member", roles: ["member"], permissions: [], attributes: {}, ...p });
const owner = me({ role: "owner", permissions: ["view_audit", "manage_workspace"] });
const admin = me({ role: "admin", permissions: ["view_audit", "manage_workspace"] }); // an admin with every workspace permission
const manager = me({ role: "member", permissions: ["view_audit", "manage_workspace"] });
const auditor = me({ role: "member", permissions: ["view_audit"] });

const grant = (p: Partial<AccessGrantDTO> = {}): AccessGrantDTO => ({
  id: "g1",
  workspaceId: "w",
  workspaceSlug: "w",
  userId: "q",
  userEmail: "quinn@example.com",
  scope: "read",
  reason: "ticket 77 hidden data",
  ticket: null,
  createdAt: "2026-10-04T10:00:00Z",
  expiresAt: "2026-10-04T12:00:00Z",
  revokedAt: null,
  revokedBy: null,
  state: "active",
  includeHidden: "none",
  includeHiddenDecidedBy: null,
  includeHiddenDecidedAt: null,
  includeHiddenReason: null,
  ...p,
});

describe("[security] hiddenColumnActions (Decision Q12 (c): the OWNER decides)", () => {
  test("the owner of a pending request can approve or refuse", () =>
    assert.deepEqual(hiddenColumnActions(owner, grant({ includeHidden: "pending" })), ["approve", "refuse"]));

  test("the grant's own holder gets no action, even as the workspace owner", () => {
    const self = me({ role: "owner", userId: "q", permissions: ["manage_workspace"] });
    assert.deepEqual(hiddenColumnActions(self, grant({ includeHidden: "pending" })), []);
    assert.deepEqual(hiddenColumnActions(self, grant({ includeHidden: "approved" })), []);
  });

  test("the owner of an approved flag can withdraw", () =>
    assert.deepEqual(hiddenColumnActions(owner, grant({ includeHidden: "approved" })), ["withdraw"]));

  test("nobody but the owner gets an action: not an admin with every permission, not manage_workspace, not view_audit", () => {
    for (const who of [admin, manager, auditor, me({})])
      for (const state of ["none", "pending", "approved", "refused"] as const)
        assert.deepEqual(hiddenColumnActions(who, grant({ includeHidden: state })), [], `${who.role}/${state}`);
  });

  test("a withdrawn or refused flag is final: no actions, not even for the owner", () => {
    assert.deepEqual(hiddenColumnActions(owner, grant({ includeHidden: "refused", includeHiddenReason: "enough for now", includeHiddenDecidedBy: "z" })), []);
    assert.deepEqual(hiddenColumnActions(owner, grant({ includeHidden: "none" })), []);
  });

  test("an ended grant has no actions in any state", () => {
    for (const state of ["expired", "revoked"] as const)
      for (const flag of ["pending", "approved"] as const) assert.deepEqual(hiddenColumnActions(owner, grant({ state, includeHidden: flag })), [], `${state}/${flag}`);
  });
});

describe("[security] canRevokeGrant", () => {
  test("owner or manage_workspace, on a live grant only", () => {
    assert.equal(canRevokeGrant(owner, grant()), true);
    assert.equal(canRevokeGrant(manager, grant()), true);
    assert.equal(canRevokeGrant(auditor, grant()), false);
    assert.equal(canRevokeGrant(me({}), grant()), false);
    assert.equal(canRevokeGrant(owner, grant({ state: "revoked" })), false);
    assert.equal(canRevokeGrant(owner, grant({ state: "expired" })), false);
  });
});

describe("[builder-ui] orderGrants", () => {
  test("pending hidden-column requests first, then live grants, newest first within each", () => {
    const a = grant({ id: "a", createdAt: "2026-10-04T09:00:00Z" });
    const b = grant({ id: "b", createdAt: "2026-10-04T08:00:00Z", includeHidden: "pending" });
    const c = grant({ id: "c", createdAt: "2026-10-04T10:00:00Z", state: "expired" });
    const d = grant({ id: "d", createdAt: "2026-10-04T07:00:00Z", includeHidden: "pending" });
    const e = grant({ id: "e", createdAt: "2026-10-04T11:00:00Z", state: "revoked", includeHidden: "pending" }); // an ended grant's request has lapsed
    assert.deepEqual(orderGrants([c, a, e, d, b]).map((g) => g.id), ["b", "d", "a", "e", "c"]);
  });
});
