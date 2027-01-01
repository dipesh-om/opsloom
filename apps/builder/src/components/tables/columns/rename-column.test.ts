import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { qk } from "../../../lib/query-keys.ts";
import { blockerLines, columnKeyProblem, dependentLines, renameInvalidations, renameRefusal } from "./rename-column.ts";

describe("[platform] [builder-ui] column key rename", () => {
  test("an unchanged, malformed or taken key is a problem; a fresh one is not", () => {
    assert.equal(columnKeyProblem("puc", "puc", []), null);
    assert.match(columnKeyProblem("Puc Expiry", "puc", []) ?? "", /lowercase/);
    assert.match(columnKeyProblem("9x", "puc", []) ?? "", /lowercase/);
    assert.match(columnKeyProblem("puc_expiry", "puc", ["puc_expiry"]) ?? "", /already taken/);
    assert.equal(columnKeyProblem("puc_expiry", "puc", ["puc"]), null);
  });

  test("dependents group by kind with readable labels, keys only", () => {
    assert.deepEqual(dependentLines(["calc:days_left", "form:vehicle_intake", "calc:next_service", "workflow:car_drop", "mystery:thing"]), [
      "Calculated columns: days_left, next_service",
      "Forms: vehicle_intake",
      "Workflows: car_drop",
      "mystery: thing",
    ]);
    assert.deepEqual(dependentLines([]), []);
  });

  test("duplicate_key reads as a field error; other failures give no field text", () => {
    assert.equal(renameRefusal(new PlatformHttpError(409, "duplicate_key", "dup")), "That key is already taken.");
    assert.equal(renameRefusal(new PlatformHttpError(404, "not_found", "nf")), null);
    assert.equal(renameRefusal(new Error("x")), null);
  });

  test("every kind the server lists has a label, setting parts are named, and nothing falls back to the raw kind", () => {
    const kinds = ["calc", "row_check", "form", "view", "related_view", "report", "workflow", "inflow", "access_scope", "setting", "row_key", "binding", "module_access", "invoker", "workflow_access"];
    for (const k of kinds) assert.ok(!dependentLines([`${k}:x`])[0]!.startsWith(`${k}:`), k);
    assert.deepEqual(dependentLines(["setting:recordLayout", "setting:countPills", "setting:birthdayRule", "row_key:vehicles", "binding:car_drop"]), [
      "Table settings: Record layout, Count pills, Birthday rule",
      "Row key of a config table: vehicles",
      "Status bindings: car_drop",
    ]);
  });

  test("blockers name the object that stops the rename; none gives no lines", () => {
    assert.deepEqual(blockerLines(undefined), []);
    assert.deepEqual(blockerLines([]), []);
    assert.deepEqual(blockerLines(["workflow:car_drop", "workflow:intake", "recompute:vehicles"]), [
      "Workflows with a draft or open runs: car_drop, intake",
      "recompute: vehicles",
    ]);
  });

  test("a rename refreshes the table, its rows and views, forms, workflows, reports, rules, syncs and the other tables", () => {
    const keys = renameInvalidations("w1", "t1").map((k) => JSON.stringify(k));
    for (const want of [qk.table("t1"), ["table"], ["row"], qk.tableRules("t1"), qk.forms("w1"), ["form"], ["formVersion"], qk.workflows("w1"), ["workflow"], ["graph"], qk.reportsAll("w1"), ["report"], qk.syncs("t1"), qk.tableAccess("t1")]) {
      assert.ok(keys.includes(JSON.stringify(want)), JSON.stringify(want));
    }
  });

  test("personal views are a count, never an id; calc and job blockers have readable labels", () => {
    assert.deepEqual(dependentLines(["personal_view:0198a1", "personal_view:0198a2", "view:big"]), ["Personal views: 2", "Views: big"]);
    assert.deepEqual(blockerLines(["calc:twice", "calc_recompute:twice", "calc_backfill:twice", "module_access:member"]), [
      "Calculated columns still recomputing: twice",
      "Recompute queued: twice",
      "Backfill queued: twice",
      "Module access scopes shared with other tables: member",
    ]);
  });
});
