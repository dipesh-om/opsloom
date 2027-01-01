import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { can, showsBuilderLink } from "./permissions.ts";

describe("[platform] can()", () => {
  test("owner and admin hold every permission except unmask_data, which only a role gives (SP-CB-09)", () => {
    for (const role of ["owner", "admin"] as const) {
      assert.equal(can({ role, permissions: [] }, "manage_tables"), true);
      assert.equal(can({ role, permissions: [] }, "unmask_data"), false);
      assert.equal(can({ role, permissions: ["unmask_data"] }, "unmask_data"), true);
    }
  });
  test("a member holds what its roles list", () => {
    assert.equal(can({ role: "member", permissions: ["unmask_data"] }, "unmask_data"), true);
    assert.equal(can({ role: "member", permissions: [] }, "unmask_data"), false);
    assert.equal(can(null, "unmask_data"), false);
  });
});

describe("[platform] showsBuilderLink()", () => {
  test("owner and admin see Open builder", () => {
    for (const role of ["owner", "admin"] as const) assert.equal(showsBuilderLink({ role, permissions: [] }), true);
  });
  test("a member whose permissions the ops panel already serves (CSV import, export) doesn't", () => {
    assert.equal(showsBuilderLink({ role: "member", permissions: ["run_inflow_import"] }), false);
    assert.equal(showsBuilderLink({ role: "member", permissions: ["run_inflow_import", "export_data"] }), false);
    assert.equal(showsBuilderLink({ role: "member", permissions: [] }), false);
    assert.equal(showsBuilderLink(null), false);
  });
  test("a member with a builder-only permission does", () => {
    assert.equal(showsBuilderLink({ role: "member", permissions: ["design_workflows"] }), true);
    assert.equal(showsBuilderLink({ role: "member", permissions: ["run_inflow_import", "monitor_runs"] }), true);
  });
});
