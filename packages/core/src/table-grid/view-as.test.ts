import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { EffectiveAccess, ExplainResult } from "@wb/types";
import { canSeeRecord, disabledActions, foldReasons, hiddenColumnKeys, previewAccess, viewAsParam, viewAsScreen, viewAsSubject, whyBecause, type ViewAsTarget } from "./view-as.ts";

const role: ViewAsTarget = { kind: "role", key: "clerk", name: "Clerk" };
const user: ViewAsTarget = { kind: "user", id: "u-1", name: "Dave" };

const access: EffectiveAccess = {
  tableId: "t1",
  actions: ["view", "create", "edit", "comment", "export"],
  columns: { name: "edit", amount: "read", notes: "hidden" },
  transitions: { w1: [{ key: "submit", condition: null }] },
  startable: ["w1"],
  canManage: true,
};

describe("[ops-ui] view as", () => {
  test("the request value and the explain subject of a role and of a member", () => {
    assert.equal(viewAsParam(role), "role:clerk");
    assert.equal(viewAsParam(user), "user:u-1");
    assert.deepEqual(viewAsSubject(role), { roleKey: "clerk" });
    assert.deepEqual(viewAsSubject(user), { userId: "u-1" });
  });

  test("the preview never writes: edit columns become read, only reading actions stay, no transitions", () => {
    const p = previewAccess(access);
    assert.deepEqual(p.columns, { name: "read", amount: "read", notes: "hidden" });
    assert.deepEqual(p.actions, ["view", "export"]);
    assert.deepEqual(p.transitions, {});
    assert.deepEqual(p.startable, []);
    assert.equal(p.canManage, false);
    assert.deepEqual(access.columns, { name: "edit", amount: "read", notes: "hidden" }, "the input is not changed");
  });

  test("hidden columns and the actions the subject lacks", () => {
    assert.deepEqual(hiddenColumnKeys(access), ["notes"]);
    assert.deepEqual(disabledActions(access), ["delete", "assign", "manage"]);
  });

  test("the reasons for one column or action", () => {
    const reasons: ExplainResult["reasons"] = [
      { subject: "column", key: "notes", allowed: false, because: "Role clerk has no grant on notes" },
      { subject: "column", key: "amount", allowed: true, because: "read" },
      { subject: "action", key: "notes", allowed: true, because: "not this one" },
    ];
    assert.deepEqual(whyBecause(reasons, "column", "notes"), ["Role clerk has no grant on notes"]);
    assert.deepEqual(whyBecause(reasons, "column", "zzz"), []);
  });

  test("fails closed: a target without explained access never renders the caller's own view", () => {
    assert.equal(viewAsScreen({ active: false, pending: false, access: undefined }), "own");
    assert.equal(viewAsScreen({ active: true, pending: true, access: undefined }), "loading");
    // the explain answered an error (unknown_role, 5xx): pending is over and there is still no access
    assert.equal(viewAsScreen({ active: true, pending: false, access: undefined }), "error");
    assert.equal(viewAsScreen({ active: true, pending: false, access }), "preview");
  });

  test("reasons narrow the access: a denied column is hidden, a denied view removes the action", () => {
    const folded = foldReasons(access, [
      { subject: "column", key: "amount", allowed: false, because: "no grant" },
      { subject: "column", key: "name", allowed: true, because: "edit" },
      { subject: "column", key: "ghost", allowed: false, because: "not a column" },
      { subject: "action", key: "view", allowed: false, because: "row scope" },
    ]);
    assert.deepEqual(folded.columns, { name: "edit", amount: "hidden", notes: "hidden" });
    assert.equal(canSeeRecord(folded), false);
    assert.equal(canSeeRecord(foldReasons(access, [])), true);
    assert.deepEqual(access.columns, { name: "edit", amount: "read", notes: "hidden" }, "the input is not changed");
  });
});
