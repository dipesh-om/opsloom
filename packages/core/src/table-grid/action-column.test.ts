import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AvailableTransitionDTO, ColumnDTO, TableWorkflowDTO } from "@wb/types";
import { ACTION_COLUMN_ID, ACTION_COLUMN_WIDTH, actionColumnWanted, allGroups, moreGroups, rowActions, statusCellControls } from "./action-column.ts";
import { fromGridLayout, toGridLayout } from "./layout.ts";
import type { WaitingTask } from "./waiting.ts";

const tr = (key: string, name = key, optional = false): AvailableTransitionDTO => ({ key, name, toState: key, formVersionId: null, bulkCapable: false, optional, hasChecks: false, hasPreCalls: false });
const task = (rowId: string, statusColumnId: string, transitions: AvailableTransitionDTO[]): WaitingTask =>
  ({ run: { id: `run-${rowId}-${statusColumnId}`, tableId: "t1", rowId, statusColumnId }, row: { id: rowId, title: rowId }, transitions }) as unknown as WaitingTask;
const binding = (statusColumnId: string, workflowId: string, over: Partial<TableWorkflowDTO> = {}): TableWorkflowDTO =>
  ({ workflowId, statusColumnId, startPolicy: "manual", restartPolicy: "never", ...over }) as unknown as TableWorkflowDTO;
const flow = { id: "c-flow", key: "flow", label: "Flow" };
const qa = { id: "c-qa", key: "qa", label: "QA" };
const row = (values: Record<string, unknown> = {}) => ({ id: "r1", values });
const nothing = () => undefined;

describe("[ops-ui] the Action column", () => {
  test("the column exists only on the ops table page: a waiting context, a table that is not read-only, and at least one bound workflow", () => {
    assert.equal(actionColumnWanted({ waiting: true, readOnly: false, boundWorkflows: 1 }), true);
    assert.equal(actionColumnWanted({ waiting: true, readOnly: false, boundWorkflows: 2 }), true);
    assert.equal(actionColumnWanted({ waiting: false, readOnly: false, boundWorkflows: 1 }), false, "the builder, a report and a view-as preview have no waiting context");
    assert.equal(actionColumnWanted({ waiting: true, readOnly: true, boundWorkflows: 1 }), false);
    assert.equal(actionColumnWanted({ waiting: true, readOnly: false, boundWorkflows: 0 }), false, "a table with no bound workflow");
  });

  test("a status cell in the ops grid is the pill and nothing else; without a waiting context it keeps today's chevron menu", () => {
    assert.equal(statusCellControls({ waiting: true, readOnly: false }), "pill");
    assert.equal(statusCellControls({ waiting: true, readOnly: true }), "pill");
    assert.equal(statusCellControls({ waiting: false, readOnly: true }), "pill");
    assert.equal(statusCellControls({ waiting: false, readOnly: false }), "chevron");
  });

  test("a row that waits on the reader: the first transition is the named button, the rest (optional ones too) are in More actions", () => {
    const t = task("r1", flow.id, [tr("approve", "Approve mandate"), tr("send_back", "Send back"), tr("note", "Add a note", true)]);
    const m = rowActions({ row: row({ flow: "submitted" }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: (r, c) => (r === "r1" && c === flow.id ? t : undefined), tasksLoaded: true, startable: ["wf1"] });
    assert.equal(m.main?.kind, "transition");
    assert.equal(m.main?.kind === "transition" ? m.main.transition.name : "", "Approve mandate");
    assert.deepEqual(moreGroups(m).flatMap((g) => g.items.map((i) => (i.kind === "transition" ? i.transition.name : "Start"))), ["Send back", "Add a note"]);
    assert.equal(moreGroups(m)[0]?.label, null, "one status column: no group label");
  });

  test("an optional transition is never the named button, even first in server order: the first non-optional one is, the optional one waits in More actions", () => {
    const t = task("r1", flow.id, [tr("note", "Add a note", true), tr("approve", "Approve mandate")]);
    const m = rowActions({ row: row({ flow: "submitted" }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: () => t, tasksLoaded: true, startable: ["wf1"] });
    assert.equal(m.main?.kind === "transition" ? m.main.transition.name : "", "Approve mandate");
    assert.deepEqual(moreGroups(m).flatMap((g) => g.items.map((i) => (i.kind === "transition" ? i.transition.name : "Start"))), ["Add a note"]);
  });

  test("a task whose transitions are all optional has no named button", () => {
    const t = task("r1", flow.id, [tr("note", "Add a note", true), tr("flag", "Flag", true)]);
    const m = rowActions({ row: row({ flow: "submitted" }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: () => t, tasksLoaded: true, startable: ["wf1"] });
    assert.equal(m.main, null);
  });

  test("with two columns the named button is the first non-optional action across them, not the first column's optional one", () => {
    const a = task("r1", flow.id, [tr("note", "Add a note", true)]);
    const b = task("r1", qa.id, [tr("review", "Review")]);
    const m = rowActions({ row: row({ flow: "submitted", qa: "open" }), columns: [flow, qa], bindings: [binding(flow.id, "wf1"), binding(qa.id, "wf2")], find: (_r, c) => (c === flow.id ? a : b), tasksLoaded: true, startable: [] });
    assert.equal(m.main?.kind === "transition" ? m.main.transition.name : "", "Review");
  });

  test("while the tasks load, a row with a started status column offers no Start: the button the reader aims at would turn into the waiting action", () => {
    const both = { columns: [flow, qa], bindings: [binding(flow.id, "wf1"), binding(qa.id, "wf2")], find: nothing, startable: ["wf1", "wf2"] };
    const loading = rowActions({ ...both, row: row({ flow: "submitted", qa: null }), tasksLoaded: false });
    assert.equal(loading.main, null);
    assert.deepEqual(allGroups(loading), []);
    const loaded = rowActions({ ...both, row: row({ flow: "submitted", qa: null }), tasksLoaded: true });
    assert.deepEqual(loaded.main, { kind: "start", columnId: qa.id, name: "Start QA" });
  });

  test("while the tasks load, a row with nothing started anywhere still offers Start (no task can exist for it)", () => {
    const m = rowActions({ row: row({ flow: null, qa: null }), columns: [flow, qa], bindings: [binding(flow.id, "wf1"), binding(qa.id, "wf2")], find: nothing, tasksLoaded: false, startable: ["wf1", "wf2"] });
    assert.deepEqual(m.main, { kind: "start", columnId: flow.id, name: "Start Flow" });
  });

  test("with two bound status columns a Start names its column (button and menu item), with one it is just Start", () => {
    const two = rowActions({ row: row({ flow: null, qa: null }), columns: [flow, qa], bindings: [binding(flow.id, "wf1"), binding(qa.id, "wf2")], find: nothing, tasksLoaded: true, startable: ["wf1", "wf2"] });
    assert.deepEqual(allGroups(two).flatMap((g) => g.items.map((i) => (i.kind === "start" ? i.name : ""))), ["Start Flow", "Start QA"]);
    const one = rowActions({ row: row({ flow: null }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: nothing, tasksLoaded: true, startable: ["wf1"] });
    assert.deepEqual(one.main, { kind: "start", columnId: flow.id, name: "Start" });
  });

  test("a row with no state yet on a bound column the reader may start: a Start button, and nothing else", () => {
    const m = rowActions({ row: row({ flow: null }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: nothing, tasksLoaded: true, startable: ["wf1"] });
    assert.deepEqual(m.main, { kind: "start", columnId: flow.id, name: "Start" });
    assert.deepEqual(moreGroups(m), []);
    const empty = rowActions({ row: row({ flow: "" }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: nothing, tasksLoaded: true, startable: ["wf1"] });
    assert.equal(empty.main?.kind, "start", "an empty string is no state either");
  });

  test("no Start where the reader may not start the workflow, or the policy is not manual", () => {
    assert.equal(rowActions({ row: row({ flow: null }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: nothing, tasksLoaded: true, startable: [] }).main, null);
    assert.equal(rowActions({ row: row({ flow: null }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: nothing, tasksLoaded: true, startable: ["other"] }).main, null);
    assert.equal(rowActions({ row: row({ flow: null }), columns: [flow], bindings: [binding(flow.id, "wf1", { startPolicy: "on_create" } as never)], find: nothing, tasksLoaded: true, startable: ["wf1"] }).main, null);
  });

  test("a row with nothing for the reader is empty: a finished run (even one that could restart), a row whose only actions are optional (no task), another reader's row", () => {
    const restartable = binding(flow.id, "wf1", { restartPolicy: "when_final" } as never);
    const finished = rowActions({ row: row({ flow: "approved" }), columns: [flow], bindings: [restartable], find: nothing, tasksLoaded: true, startable: ["wf1"] });
    assert.equal(finished.main, null, "a restart is on the record page only");
    assert.deepEqual(allGroups(finished), []);
    const optionalOnly = rowActions({ row: row({ flow: "submitted" }), columns: [flow], bindings: [binding(flow.id, "wf1")], find: nothing, tasksLoaded: true, startable: ["wf1"] });
    assert.equal(optionalOnly.main, null, "no task is made for optional transitions (wb#1002), so the lookup has none");
    assert.deepEqual(allGroups(optionalOnly), []);
  });

  test("two bound status columns still give one cell: the first waiting action is the button, the rest are grouped under each column's label, a second Start included", () => {
    const t = task("r1", flow.id, [tr("approve", "Approve mandate"), tr("send_back", "Send back")]);
    const m = rowActions({
      row: row({ flow: "submitted", qa: null }),
      columns: [flow, qa],
      bindings: [binding(flow.id, "wf1"), binding(qa.id, "wf2")],
      find: (r, c) => (r === "r1" && c === flow.id ? t : undefined),
      tasksLoaded: true, startable: ["wf1", "wf2"],
    });
    assert.equal(m.main?.kind === "transition" ? m.main.transition.name : "", "Approve mandate");
    const more = moreGroups(m);
    assert.deepEqual(more.map((g) => g.label), ["Flow", "QA"]);
    assert.deepEqual(more[0]!.items.map((i) => (i.kind === "transition" ? i.transition.name : "Start")), ["Send back"]);
    assert.deepEqual(more[1]!.items.map((i) => i.kind), ["start"]);
    // the narrow cell's one menu holds every action, the main one first
    const all = allGroups(m);
    assert.deepEqual(all.map((g) => g.label), ["Flow", "QA"]);
    assert.equal(all[0]!.items[0], m.main);
  });

  test("with two columns and a waiting task only on the second, the second's first action is the button and the first column's Start moves to the menu", () => {
    const t = task("r1", qa.id, [tr("review", "Review")]);
    const m = rowActions({
      row: row({ flow: null, qa: "in_review" }),
      columns: [flow, qa],
      bindings: [binding(flow.id, "wf1"), binding(qa.id, "wf2")],
      find: (r, c) => (c === qa.id ? t : undefined),
      tasksLoaded: true, startable: ["wf1", "wf2"],
    });
    assert.deepEqual(m.main, { kind: "start", columnId: flow.id, name: "Start Flow" }, "column order decides which action is first");
    assert.deepEqual(moreGroups(m).map((g) => g.label), ["QA"]);
  });

  test("the column's default width is 180 px, a fixed id that no table column can carry", () => {
    assert.equal(ACTION_COLUMN_WIDTH, 180);
    assert.ok(ACTION_COLUMN_ID.startsWith("__"), "column keys are lower-case words: a double underscore cannot clash");
  });

  test("the Action column never reaches the saved layout: a grid layout that mentions it writes no entry for it, and a saved one never reads it back", () => {
    const cols = [{ key: "name", deletedAt: null, position: 0 }, { key: "flow", deletedAt: null, position: 1 }] as unknown as ColumnDTO[];
    const written = fromGridLayout([{ id: "name" }, { id: ACTION_COLUMN_ID, pinned: true }, { id: "flow" }], cols);
    assert.deepEqual(written.map((c) => c.key), ["name", "flow"]);
    assert.deepEqual(written.map((c) => c.position), [0, 1]);
    const read = toGridLayout([{ key: ACTION_COLUMN_ID, position: 0 }, { key: "flow", position: 1 }], cols);
    assert.deepEqual(read.map((g) => g.id), ["flow", "name"]);
  });
});
