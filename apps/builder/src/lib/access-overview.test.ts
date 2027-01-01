import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModuleAccessGrant, TableAccessGrant, WorkflowAccess } from "@wb/types";
import { FULL_ACCESS_CELL, isFullAccessRole, fullAccessCell, moduleAccessHref, tableAccessHref, tableCell, workflowAccessHref, workflowCell, workflowTabParam } from "./access-overview.ts";

const tg = (actions: TableAccessGrant["actions"], scopes: TableAccessGrant["scopes"] = {}): TableAccessGrant => ({ id: "g", tableId: "t", roleKey: "r", actions, scopes });
const wa = (over: Partial<WorkflowAccess> = {}): WorkflowAccess => ({ workflowId: "w", roleKey: "r", canStart: false, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false, ...over });

describe("[builder-ui] access overview", () => {
  test("a table cell lists the granted actions, flags a scope, and is empty without a grant", () => {
    assert.equal(tableCell(undefined, undefined), null);
    assert.deepEqual(tableCell(tg(["view", "edit"]), undefined), { text: "view, edit", scoped: false, inherited: false });
    assert.deepEqual(tableCell(tg(["view"], { view: { "==": [1, 1] } }), undefined), { text: "view", scoped: true, inherited: false });
    assert.equal(tableCell(tg(["view"], { view: null }), undefined)!.scoped, false); // null = no restriction
    assert.equal(tableCell(tg([]), undefined), null); // a grant with no action grants nothing
  });
  test("a table without its own grant shows the module default, marked inherited; its own grant wins", () => {
    const mod: ModuleAccessGrant = { id: "m", moduleId: "m", roleKey: "r", actions: ["view"], scopes: {} };
    assert.deepEqual(tableCell(undefined, mod), { text: "view", scoped: false, inherited: true });
    assert.deepEqual(tableCell(tg(["edit"]), mod), { text: "edit", scoped: false, inherited: false });
  });
  test("a workflow cell names what the role can do", () => {
    assert.equal(workflowCell(undefined), null);
    assert.equal(workflowCell(wa()), null);
    assert.deepEqual(workflowCell(wa({ canStart: true, canViewRuns: true })), { text: "start, view runs", scoped: false, inherited: false });
    assert.deepEqual(workflowCell(wa({ canStart: true, startCondition: { "==": [1, 1] }, canDesign: true, canPublish: true })), { text: "start, design, publish", scoped: true, inherited: false });
  });
  test("links open the object's own access screen; a table link can open View as for a role", () => {
    assert.equal(tableAccessHref("/w/x", "t1"), "/w/x/tables/t1?tab=access");
    assert.equal(tableAccessHref("/w/x", "t1", "ops lead"), "/w/x/tables/t1?tab=access&as=role%3Aops%20lead");
    assert.equal(moduleAccessHref("/w/x", "m1"), "/w/x/modules?access=m1");
    assert.equal(workflowAccessHref("/w/x", "w1"), "/w/x/workflows/w1?tab=access");
  });
  test("owner and admin read as all, except on a workflow that has a hub-scoped transition (nobody skips a hub scope)", () => {
    assert.deepEqual(fullAccessCell(false), FULL_ACCESS_CELL);
    assert.deepEqual(fullAccessCell(true), { text: "all, except hub-scoped transitions", scoped: true, inherited: false });
  });
  test("the workflow tab param accepts access only", () => {
    assert.equal(workflowTabParam("access"), "Access");
    assert.equal(workflowTabParam("Access"), "Access");
    assert.equal(workflowTabParam("initiators"), "Initiators");
    assert.equal(workflowTabParam("nope"), "Workflow");
    assert.equal(workflowTabParam(null), "Workflow");
  });
  test("owner and admin read as all; custom roles do not", () => {
    assert.ok(isFullAccessRole("owner") && isFullAccessRole("admin"));
    assert.ok(!isFullAccessRole("member") && !isFullAccessRole("editor"));
    assert.equal(FULL_ACCESS_CELL.text, "all");
  });
  test("an empty table grant over a module default reads as an explicit override, not a bare none", () => {
    const mod: ModuleAccessGrant = { id: "m", moduleId: "m", roleKey: "r", actions: ["view"], scopes: {} };
    assert.deepEqual(tableCell(tg([]), mod), { text: "none", scoped: false, inherited: false, overrides: true });
    assert.equal(tableCell(tg([]), undefined), null);
  });
});
