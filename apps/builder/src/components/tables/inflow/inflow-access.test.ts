import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MeDTO, PermissionKey } from "@wb/types";
import { inflowTabMode } from "./inflow-access.ts";

const me = (permissions: PermissionKey[], role: MeDTO["role"] = "member") => ({ role, permissions });

describe("[builder-ui] Inflow tab mode", () => {
  test("manage_inflow manages, whatever else is held", () => {
    assert.equal(inflowTabMode(me(["manage_inflow"])), "manage");
    assert.equal(inflowTabMode(me(["manage_inflow", "run_inflow_import", "view_inflow_runs"])), "manage");
  });
  test("an owner or admin manages", () => {
    assert.equal(inflowTabMode(me([], "owner")), "manage");
    assert.equal(inflowTabMode(me([], "admin")), "manage");
  });
  test("view_inflow_runs alone only views", () => assert.equal(inflowTabMode(me(["view_inflow_runs"])), "view"));
  test("run_inflow_import alone imports and reads the history of CSV syncs", () => assert.equal(inflowTabMode(me(["run_inflow_import"])), "import"));
  test("both: views every sync and imports into CSV ones", () => assert.equal(inflowTabMode(me(["view_inflow_runs", "run_inflow_import"])), "view_import"));
  test("none of the three: null", () => {
    assert.equal(inflowTabMode(me([])), null);
    assert.equal(inflowTabMode(me(["manage_tables"])), null);
  });
});
