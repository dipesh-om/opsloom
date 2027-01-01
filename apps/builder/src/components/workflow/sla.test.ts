import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SlaRunDTO } from "@wb/types";
import { dueText, groupByState, slaChip, slaFiltersFromParams, slaFiltersToSearch, slaQuery } from "./sla.ts";

const item = (over: Partial<SlaRunDTO> = {}): SlaRunDTO => ({
  runId: "r1",
  runNo: 1,
  workflowId: "w1",
  workflowName: "Review",
  state: { key: "review", name: "Review" },
  tableId: null,
  rowId: null,
  timerKey: "t1",
  action: "notify",
  dueAt: "2026-10-16T10:00:00.000000Z",
  remainingMinutes: 30,
  status: "ok",
  ...over,
});

describe("[builder-ui] SLA panel", () => {
  test("filters come from the URL; a state key and a status the server knows, anything else is dropped", () => {
    assert.deepEqual(slaFiltersFromParams({ state: " review ", status: "at_risk" }), { state: "review", status: "at_risk" });
    assert.deepEqual(slaFiltersFromParams({ state: "", status: "late" }), {});
    assert.deepEqual(slaFiltersFromParams({ state: ["a", "b"] }), { state: "a" });
  });

  test("filters round trip through the address, in a fixed order, and are empty without filters", () => {
    assert.equal(slaFiltersToSearch({}), "");
    assert.equal(slaFiltersToSearch({ status: "breached", state: "review" }), "?state=review&status=breached");
    assert.deepEqual(slaFiltersFromParams(Object.fromEntries(new URLSearchParams(slaFiltersToSearch({ state: "a b", status: "ok" })))), { state: "a b", status: "ok" });
  });

  test("the query pins the workflow, carries the filters and a page size, and never a cursor", () => {
    assert.deepEqual(slaQuery("w1", { state: "review" }), { workflow: "w1", state: "review", limit: 50 });
    assert.equal("before" in slaQuery("w1", {}), false);
  });

  test("the chip says late, at risk or on track, with a tone for each", () => {
    assert.deepEqual(slaChip("breached"), { label: "Late", tone: "danger" });
    assert.deepEqual(slaChip("at_risk"), { label: "At risk", tone: "warning" });
    assert.deepEqual(slaChip("ok"), { label: "On track", tone: "success" });
  });

  test("due text counts down in whole units and counts up once late", () => {
    assert.equal(dueText(0), "due now");
    assert.equal(dueText(1), "due in 1 min");
    assert.equal(dueText(59), "due in 59 min");
    assert.equal(dueText(60), "due in 1 h");
    assert.equal(dueText(125), "due in 2 h 5 min");
    assert.equal(dueText(24 * 60), "due in 1 d");
    assert.equal(dueText(26 * 60), "due in 1 d 2 h");
    assert.equal(dueText(-1), "late by 1 min");
    assert.equal(dueText(-90), "late by 1 h 30 min");
    assert.equal(dueText(-3 * 24 * 60), "late by 3 d");
  });

  test("runs are grouped by state in the order of first appearance, soonest due first inside each", () => {
    const g = groupByState([
      item({ runId: "a", state: { key: "review", name: "Review" } }),
      item({ runId: "b", state: { key: "pay", name: "Pay" } }),
      item({ runId: "c", state: { key: "review", name: "Review" } }),
    ]);
    assert.deepEqual(g.map((x) => [x.key, x.items.map((i) => i.runId)]), [["review", ["a", "c"]], ["pay", ["b"]]]);
    assert.deepEqual(groupByState([]), []);
  });
});
