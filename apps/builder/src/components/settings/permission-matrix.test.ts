import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { BaseRole, MeDTO, PermissionInfoDTO, PermissionKey, RoleDTO } from "@wb/types";
import { withOptionsMode, attributeChangeRisk, canTouchRole, locksOutCaller, newKeyError, rebaseFields, attributeInputFrom, permissionMatrix, permissionsFromQuery, withPermission } from "./permission-matrix.ts";

const catalog = (): PermissionInfoDTO[] => [
  { key: "manage_forms", label: "Manage forms", description: "d", group: "Build" },
  { key: "manage_access", label: "Manage access", description: "d", group: "Access" },
  { key: "manage_roles", label: "Manage roles", description: "d", group: "Access" },
  { key: "view_audit", label: "View audit", description: "d", group: "Operations" },
];
const role = (key: string, permissions: PermissionKey[] = [], isSystem = false): RoleDTO => ({ key, name: key, description: null, permissions, isSystem, position: 0 });
const roles = (keys: string[]): RoleDTO[] => keys.map((k) => role(k, [], k === "owner" || k === "admin"));
const me = (r: BaseRole, permissions: PermissionKey[] = []): MeDTO => ({ workspaceId: "w", userId: "me", role: r, roles: [r], permissions, attributes: {} });

describe("[builder-ui] permission matrix", () => {
  test("system owner/admin columns are full and locked", () => {
    const c = permissionMatrix(catalog(), roles(["owner", "admin", "clerk"]), me("owner"))[0].rows[0].cells;
    assert.deepEqual(c.slice(0, 2).map((x) => [x.checked, x.editable]), [[true, false], [true, false]]);
    assert.deepEqual([c[2].checked, c[2].editable], [false, true]);
  });
  test("unmask_data is explicit-only: owner/admin columns are not ticked for it, and an admin who holds it through a role is locked out by removing it (SP-CB-09)", () => {
    const cat: PermissionInfoDTO[] = [...catalog(), { key: "unmask_data", label: "Unmask", description: "d", group: "Operations" }];
    const rs = [...roles(["owner", "admin"]), role("revealer", ["unmask_data"])];
    const cells = permissionMatrix(cat, rs, me("admin")).flatMap((g) => g.rows).find((r) => r.key === "unmask_data")!.cells;
    assert.deepEqual(cells.map((x) => x.checked), [false, false, true]);
    const holder: MeDTO = { ...me("admin", ["unmask_data"]), roles: ["admin", "revealer"] };
    assert.equal(locksOutCaller(holder, rs, "revealer", "unmask_data"), true);
    assert.equal(locksOutCaller({ ...holder, permissions: ["manage_forms"] }, rs, "revealer", "manage_forms"), false);
  });
  test("role editor offers ledger_read_owned beside ledger_read, as its own row a role can hold alone (PAY-GAP-8b)", () => {
    const cat: PermissionInfoDTO[] = [
      { key: "ledger_read", label: "Read ledger", description: "d", group: "ledger" },
      { key: "ledger_read_owned", label: "Read own-scope ledger", description: "d", group: "ledger" },
    ];
    const field = role("field", ["ledger_read_owned"]);
    const rows = permissionMatrix(cat, [field], me("admin")).flatMap((g) => g.rows);
    assert.deepEqual(rows.map((r) => r.key), ["ledger_read", "ledger_read_owned"]);
    assert.deepEqual(rows.map((r) => [r.cells[0].checked, r.cells[0].editable]), [[false, true], [true, true]]);
    assert.deepEqual(withPermission(["ledger_read_owned"], "ledger_read", true), ["ledger_read", "ledger_read_owned"]);
    assert.deepEqual(permissionsFromQuery(["ledger_read_owned"]), ["ledger_read_owned"]);
  });
  test("a non-admin with manage_roles can toggle only permissions they hold", () => {
    const rows = permissionMatrix(catalog(), roles(["clerk"]), me("member", ["manage_roles", "manage_forms"])).flatMap((g) => g.rows);
    assert.equal(rows.find((r) => r.key === "manage_forms")!.cells[0].editable, true);
    assert.equal(rows.find((r) => r.key === "manage_access")!.cells[0].editable, false);
  });
  test("a role holding a permission the caller lacks is locked whole (the server checks the union)", () => {
    const rows = permissionMatrix(catalog(), [role("boss", ["view_audit"])], me("member", ["manage_roles", "manage_forms"])).flatMap((g) => g.rows);
    assert.equal(rows.find((r) => r.key === "manage_forms")!.cells[0].editable, false);
    assert.equal(rows.find((r) => r.key === "view_audit")!.cells[0].checked, true);
  });
  test("without manage_roles nothing is editable, even for permissions held", () => {
    const rows = permissionMatrix(catalog(), roles(["clerk"]), me("member", ["manage_forms"])).flatMap((g) => g.rows);
    assert.ok(rows.every((r) => r.cells.every((c) => !c.editable)));
  });
  test("cells reflect the role's permissions", () => {
    const rows = permissionMatrix(catalog(), [role("clerk", ["manage_forms"])], me("admin")).flatMap((g) => g.rows);
    assert.deepEqual(rows.map((r) => r.cells[0].checked), [true, false, false, false]);
  });
  test("groups follow the catalog", () => assert.deepEqual(permissionMatrix(catalog(), [], me("owner")).map((g) => g.group), [...new Set(catalog().map((p) => p.group))]));
  test("toggling keeps catalog order and drops repeats", () => {
    assert.deepEqual(withPermission(["view_audit"], "manage_forms", true), ["manage_forms", "view_audit"]);
    assert.deepEqual(withPermission(["manage_forms", "view_audit"], "manage_forms", false), ["view_audit"]);
    assert.deepEqual(withPermission(["manage_forms"], "manage_forms", true), ["manage_forms"]);
  });
  test("?permission= values keep the known keys once, in catalog order", () => {
    assert.deepEqual(permissionsFromQuery(["view_inflow_runs", "nope", "manage_inflow", "manage_inflow"]), ["manage_inflow", "view_inflow_runs"]);
  });
});

describe("[builder-ui] attribute definitions", () => {
  test("select needs options; text refuses options; key pattern", () => {
    assert.equal(attributeInputFrom({ key: "region", label: "Region", type: "select", options: [] }).ok, false);
    assert.equal(attributeInputFrom({ key: "Region", label: "Region", type: "text" }).ok, false);
    assert.equal(attributeInputFrom({ key: "region", label: "Region", type: "text", options: [{ value: "a", label: "A" }] }).ok, false);
    assert.ok(attributeInputFrom({ key: "region", label: "Region", type: "select", options: [{ value: "south", label: "South" }] }).ok);
  });
  test("the payload is trimmed; non-select types send null options", () => {
    const r = attributeInputFrom({ key: " region ", label: " Region ", type: "text", position: 3 });
    assert.deepEqual(r.ok && r.value, { key: "region", body: { label: "Region", type: "text", options: null, source: null, position: 3 } });
  });
  test("option values must be unique and filled; key is at most 41 characters", () => {
    const dup = attributeInputFrom({ key: "r", label: "R", type: "multi_select", options: [{ value: "a", label: "A" }, { value: "a", label: "B" }] });
    assert.equal(!dup.ok && dup.errors.options, "Option values must not repeat");
    assert.equal(attributeInputFrom({ key: "r", label: "R", type: "select", options: [{ value: "", label: "A" }] }).ok, false);
    assert.equal(attributeInputFrom({ key: `a${"b".repeat(40)}`, label: "R", type: "text" }).ok, true);
    assert.equal(attributeInputFrom({ key: `a${"b".repeat(41)}`, label: "R", type: "text" }).ok, false);
  });
});

describe("[builder-ui] role and attribute rules", () => {
  test("new role key: format, taken and reserved system keys", () => {
    assert.equal(newKeyError("clerk", ["admin"]), undefined);
    assert.match(newKeyError("A", [])!, /lowercase/);
    assert.match(newKeyError("clerk", ["clerk"])!, /already used/);
    assert.match(newKeyError("member", [])!, /already used/);
    assert.match(newKeyError("owner", [])!, /already used/);
    assert.match(newKeyError("admin", [])!, /already used/);
  });
  test("canTouchRole follows the matrix lock", () => {
    const boss = role("boss", ["view_audit"]);
    assert.equal(canTouchRole(boss, me("member", ["manage_roles"])), false);
    assert.equal(canTouchRole(role("clerk", []), me("member", ["manage_roles"])), true);
    assert.equal(canTouchRole(role("clerk", []), me("member", [])), false);
    assert.equal(canTouchRole(role("admin", [], true), me("owner")), false);
    assert.equal(canTouchRole(boss, me("admin")), true);
    assert.equal(canTouchRole(role("empty", []), me("member", ["view_audit"])), false); // no manage_roles
  });
  test("locksOutCaller only when the role is the caller's sole source", () => {
    const rs = [role("a", ["manage_roles"]), role("b", ["manage_roles"])];
    const m = { ...me("member", ["manage_roles"]), roles: ["a"] };
    assert.equal(locksOutCaller(m, rs, "a", "manage_roles"), true);
    assert.equal(locksOutCaller({ ...m, roles: ["a", "b"] }, rs, "a", "manage_roles"), false);
    assert.equal(locksOutCaller(m, rs, "b", "manage_roles"), false);
    assert.equal(locksOutCaller(me("admin", ["manage_roles"]), rs, "a", "manage_roles"), false);
    assert.equal(locksOutCaller({ ...m, roles: ["a", "owner"] }, [...rs, role("owner", [], true)], "a", "manage_roles"), false);
    assert.equal(locksOutCaller({ ...m, roles: ["a", "admin"] }, [...rs, role("admin", [], true)], "a", "manage_roles"), false);
    assert.equal(locksOutCaller({ ...m, permissions: [] }, rs, "a", "manage_roles"), false); // does not hold it
  });
  test("rebaseFields keeps touched fields and follows the server for the rest", () => {
    const old = { name: "a", description: "x" };
    assert.deepEqual(rebaseFields(old, { name: "mine", description: "x" }, { name: "srv", description: "y" }), { name: "mine", description: "y" });
  });
  test("attributeChangeRisk: type change or removed/renamed option values", () => {
    const sel = { type: "select" as const, options: [{ value: "a" }, { value: "b" }] };
    assert.equal(attributeChangeRisk(sel, { ...sel }), false);
    assert.equal(attributeChangeRisk(sel, { type: "select", options: [{ value: "a" }, { value: "b" }, { value: "c" }] }), false);
    assert.equal(attributeChangeRisk(sel, { type: "select", options: [{ value: "a" }] }), true);
    assert.equal(attributeChangeRisk(sel, { type: "select", options: [{ value: "a" }, { value: "b2" }] }), true);
    assert.equal(attributeChangeRisk(sel, { type: "text", options: null }), true);
    assert.equal(attributeChangeRisk({ type: "text" }, { type: "text" }), false);
    assert.equal(attributeChangeRisk(sel, { type: "select", options: [{ value: " a " }, { value: "b " }] }), false); // trimmed
    assert.equal(attributeChangeRisk({ type: "select", options: null }, { type: "select", options: [] }), false);
    assert.equal(attributeChangeRisk({ type: "select" }, { type: "select", options: null }), false);
  });

  test("table source: sends source and null options; needs a table and a column; fixed options are unchanged", () => {
    const src = { table: "11111111-1111-4111-8111-111111111111", labelColumn: "name" };
    const ok = attributeInputFrom({ key: "hub", label: "Hub", type: "select", options: [{ value: "x", label: "X" }], source: src });
    assert.deepEqual(ok.ok && ok.value.body, { label: "Hub", type: "select", options: null, source: src, position: 0 });
    assert.equal(attributeInputFrom({ key: "hub", label: "Hub", type: "multi_select", options: [], source: { table: "", labelColumn: "" } }).ok, false);
    const noCol = attributeInputFrom({ key: "hub", label: "Hub", type: "select", options: [], source: { table: src.table, labelColumn: "" } });
    assert.equal(!noCol.ok && Boolean(noCol.errors.source), true);
    assert.equal(attributeInputFrom({ key: "hub", label: "Hub", type: "text", source: src }).ok, false);
    const fixed = attributeInputFrom({ key: "hub", label: "Hub", type: "select", options: [{ value: "x", label: "X" }], source: null });
    assert.deepEqual(fixed.ok && fixed.value.body.source, null);
  });
  test("switching mode clears the other side", () => {
    const d = { options: [{ value: "a", label: "A" }], source: null };
    assert.deepEqual(withOptionsMode(d, "table"), { options: [], source: { table: "", labelColumn: "" } });
    assert.deepEqual(withOptionsMode({ options: [], source: { table: "t", labelColumn: "c" } }, "fixed"), { options: [], source: null });
  });
  test("changing or removing a source is a risk; the same source is not", () => {
    const s = { table: "t", labelColumn: "c" };
    assert.equal(attributeChangeRisk({ type: "select", source: s }, { type: "select", source: { ...s } }), false);
    assert.equal(attributeChangeRisk({ type: "select", source: s }, { type: "select", source: { ...s, table: "u" } }), true);
    assert.equal(attributeChangeRisk({ type: "select", source: s }, { type: "select", options: [{ value: "a" }] }), true);
  });
});
