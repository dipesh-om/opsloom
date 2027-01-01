import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModuleAccessGrant, RoleDTO, TableAccessDTO, TableAccessGrant, TableAction } from "@wb/types";
import { TABLE_ACTIONS, cannotEmpty, columnLevel, grantsMatrix, rollback, scopeTarget, toggleAction, withScope, type GridChange } from "./matrix.ts";

const CREATED_BY_ME = { "==": [{ var: "row.created_by" }, { var: "actor.id" }] };
const grant = (roleKey: string, actions: TableAction[], scopes: TableAccessGrant["scopes"] = {}): TableAccessGrant => ({ id: `g-${roleKey}`, tableId: "t", roleKey, actions, scopes });
const moduleGrant = (roleKey: string, actions: TableAction[]): ModuleAccessGrant => ({ id: `m-${roleKey}`, moduleId: "m", roleKey, actions, scopes: {} });
const roles = (keys: string[]) => keys.map((key, position) => ({ key, name: key, description: "", permissions: [], isSystem: key === "owner" || key === "admin", position }) as RoleDTO);
const dto: TableAccessDTO = { grants: [grant("clerk", ["view", "create", "edit"], { edit: CREATED_BY_ME })], columns: [], inherited: [moduleGrant("approver", ["view"])] };

describe("[builder-ui] access matrix", () => {
  test("the eight table actions", () => assert.deepEqual(TABLE_ACTIONS, ["view", "create", "edit", "delete", "comment", "assign", "export", "manage"]));

  test("rows mark module inheritance", () =>
    assert.deepEqual(grantsMatrix(dto, roles(["clerk", "approver"])).map((r) => [r.roleKey, r.inheritedFrom]), [["clerk", null], ["approver", "module"]]));

  test("a table grant overrides the module default for its role", () => {
    const both: TableAccessDTO = { ...dto, inherited: [moduleGrant("clerk", ["view"])] };
    const [row] = grantsMatrix(both, roles(["clerk"]));
    assert.deepEqual([row.actions, row.inheritedFrom, row.overridesModule], [["view", "create", "edit"], null, true]);
  });

  test("roles without any grant have no actions; owner and admin are all and locked", () => {
    const rows = grantsMatrix(dto, roles(["owner", "admin", "nobody"]));
    assert.deepEqual(rows.map((r) => [r.roleKey, r.locked, r.actions.length]), [["owner", true, 8], ["admin", true, 8], ["nobody", false, 0]]);
  });

  test("removing an action drops its scope", () => assert.deepEqual(toggleAction(grantsMatrix(dto, roles(["clerk"]))[0], "edit"), { actions: ["view", "create"], scopes: {} }));

  test("adding an action keeps the canonical order and the other scopes", () =>
    assert.deepEqual(toggleAction(grantsMatrix(dto, roles(["clerk"]))[0], "delete"), { actions: ["view", "create", "edit", "delete"], scopes: { edit: CREATED_BY_ME, delete: CREATED_BY_ME } }));

  test("column level inherits from actions", () => {
    assert.deepEqual(columnLevel(dto, { actions: ["view", "edit"] }, "c1", "clerk"), { level: "edit", inherited: true });
    assert.deepEqual(columnLevel(dto, { actions: ["view"] }, "c1", "approver"), { level: "read", inherited: true });
    assert.deepEqual(columnLevel(dto, { actions: [] }, "c1", "nobody"), { level: "hidden", inherited: true });
    assert.deepEqual(columnLevel({ ...dto, columns: [{ tableId: "t", columnId: "c1", roleKey: "clerk", level: "hidden" }] }, { actions: ["view", "edit"] }, "c1", "clerk"), { level: "hidden", inherited: false });
  });

  test("rollback restores the exact previous state", () => {
    const s0 = { clerk: { actions: ["view"], scopes: {} } as Record<string, unknown> };
    const ch: GridChange = { path: ["clerk", "actions"], before: ["view"], after: ["view", "delete"] };
    const s1 = { clerk: { actions: ["view", "delete"], scopes: {} } as Record<string, unknown> };
    assert.deepEqual(rollback(s1, ch), s0);
    assert.deepEqual(s1, { clerk: { actions: ["view", "delete"], scopes: {} } });
  });

  test("rollback of a change to a missing key removes the key again", () => {
    const s0: Record<string, unknown> = { a: 1 };
    const ch: GridChange = { path: ["b"], before: undefined, after: 2 };
    const s1: Record<string, unknown> = { a: 1, b: 2 };
    assert.deepEqual(rollback(s1, ch), s0);
    assert.ok(!("b" in rollback(s1, ch)));
  });
});

describe("[builder-ui] table-level none", () => {
  const base = { actions: ["view"] as TableAction[], inheritedFrom: null, overridesModule: false, locked: false };
  test("the last action of a row with a module default cannot be removed", () => {
    assert.equal(cannotEmpty({ ...base, inheritedFrom: "module" }, "view"), true);
    assert.equal(cannotEmpty({ ...base, overridesModule: true }, "view"), true);
  });
  test("other rows and other actions can", () => {
    assert.equal(cannotEmpty(base, "view"), false);
    assert.equal(cannotEmpty({ ...base, actions: ["view", "edit"], overridesModule: true }, "view"), false);
    assert.equal(cannotEmpty({ ...base, overridesModule: true }, "edit"), false);
  });

  test("scopeTarget finds the live row only while the role still holds the action", () => {
    const rows = grantsMatrix(dto, roles(["owner", "clerk", "approver"]));
    assert.equal(scopeTarget(rows, "clerk", "edit")?.roleKey, "clerk");
    assert.equal(scopeTarget(rows, "clerk", "delete"), null);
    assert.equal(scopeTarget(rows, "ghost", "view"), null);
    assert.equal(scopeTarget(rows, "owner", "view"), null);
  });

  // the server refuses a grant that holds delete, scopes create or edit and has no delete key (an absent scope means every row)
  describe("delete scope is explicit next to a scoped create or edit", () => {
    const clerk = () => grantsMatrix(dto, roles(["clerk"]))[0];
    test("ticking Delete on a role whose Edit is scoped takes the Edit scope, not every row", () =>
      assert.deepEqual(toggleAction(clerk(), "delete").scopes, { edit: CREATED_BY_ME, delete: CREATED_BY_ME }));
    test("ticking Delete next to a scoped Create and an unscoped Edit takes the Create scope", () =>
      assert.deepEqual(toggleAction({ actions: ["view", "create", "edit"], scopes: { create: CREATED_BY_ME } }, "delete").scopes, { create: CREATED_BY_ME, delete: CREATED_BY_ME }));
    test("a loaded delete: null or scoped delete survives an unrelated toggle", () => {
      const held = (d: unknown) => ({ actions: ["view", "edit", "delete"] as TableAction[], scopes: { edit: CREATED_BY_ME, delete: d } as TableAccessGrant["scopes"] });
      assert.deepEqual(toggleAction(held(null), "view").scopes, { edit: CREATED_BY_ME, delete: null });
      assert.deepEqual(toggleAction(held(CREATED_BY_ME), "export").scopes, { edit: CREATED_BY_ME, delete: CREATED_BY_ME });
    });
    test("choosing All rows for Delete next to a scoped Edit keeps the explicit null", () => {
      const held = { ...clerk(), actions: ["view", "create", "edit", "delete"] as TableAction[], scopes: { edit: CREATED_BY_ME, delete: CREATED_BY_ME } };
      assert.deepEqual(withScope(held, "delete", null).scopes, { edit: CREATED_BY_ME, delete: null });
    });
    test("scoping Edit on a role that holds an unscoped Delete adds delete: null", () => {
      const open = { actions: ["view", "edit", "delete"] as TableAction[], scopes: {} };
      assert.deepEqual(withScope(open, "edit", CREATED_BY_ME).scopes, { edit: CREATED_BY_ME, delete: null });
    });
    test("a scoped Delete is kept, and no scoped create or edit leaves the key out", () => {
      const open = { actions: ["view", "edit", "delete"] as TableAction[], scopes: {} };
      assert.deepEqual(withScope(open, "delete", CREATED_BY_ME).scopes, { delete: CREATED_BY_ME });
      assert.deepEqual(withScope({ actions: open.actions, scopes: { edit: CREATED_BY_ME, delete: null } }, "edit", null).scopes, {});
      assert.deepEqual(toggleAction({ actions: ["view"], scopes: {} }, "delete").scopes, {});
    });
    test("unticking Delete drops its scope key", () =>
      assert.deepEqual(toggleAction({ actions: ["view", "edit", "delete"], scopes: { edit: CREATED_BY_ME, delete: null } }, "delete"), { actions: ["view", "edit"], scopes: { edit: CREATED_BY_ME } }));
  });
});
