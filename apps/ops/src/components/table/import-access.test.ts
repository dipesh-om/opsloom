import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { showImport } from "./import-access.ts";

const base = { permissions: [] as string[], role: "member", csvSyncs: 1, viewAs: false, archived: false, listFailed: false, access: { actions: ["view", "create", "edit"] as never[], scoped: {} } };

describe("[ops-ui] the Import button on a table", () => {
  test("owner and admin see it when the table has a CSV sync", () => {
    assert.equal(showImport({ ...base, role: "owner" }), true);
    assert.equal(showImport({ ...base, role: "admin" }), true);
  });

  test("a member sees it with manage_inflow or run_inflow_import", () => {
    assert.equal(showImport({ ...base, permissions: ["manage_inflow"] }), true);
    assert.equal(showImport({ ...base, permissions: ["run_inflow_import"] }), true);
  });

  test("view_inflow_runs alone, or no right at all, never shows it", () => {
    assert.equal(showImport({ ...base, permissions: ["view_inflow_runs"] }), false);
    assert.equal(showImport(base), false);
  });

  test("no CSV sync, a table that is archived, a failed list or a view-as preview hides it for everyone", () => {
    for (const role of ["owner", "member"]) {
      const b = { ...base, role, permissions: ["run_inflow_import"] };
      assert.equal(showImport({ ...b, csvSyncs: 0 }), false);
      assert.equal(showImport({ ...b, archived: true }), false);
      assert.equal(showImport({ ...b, listFailed: true }), false);
      assert.equal(showImport({ ...b, viewAs: true }), false);
    }
  });

  test("an import-only holder needs view, create and edit on the table, each over every row", () => {
    const only = { ...base, permissions: ["run_inflow_import"] };
    const a = (actions: string[], scoped = {}) => ({ access: { actions: actions as never[], scoped } });
    assert.equal(showImport({ ...only, ...a(["view", "create", "edit"]) }), true);
    assert.equal(showImport({ ...only, ...a(["view"]) }), false, "view only: the upload would be refused");
    assert.equal(showImport({ ...only, ...a(["view", "create"]) }), false);
    assert.equal(showImport({ ...only, ...a(["view", "create", "edit"], { edit: true }) }), false, "edit over some rows only");
    assert.equal(showImport({ ...only, access: null }), false, "not known yet");
  });

  test("manage_inflow, owner and admin are not held to the table rights (the server allows them)", () => {
    assert.equal(showImport({ ...base, permissions: ["manage_inflow"], access: { actions: ["view"] as never[], scoped: {} } }), true);
    assert.equal(showImport({ ...base, role: "owner", access: null }), true);
  });
});
