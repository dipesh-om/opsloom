import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RowDetailDTO, TableWorkflowDTO } from "@wb/types";
import { headerActions } from "./record-actions.ts";

const run = { id: "r1", status: "running", tableId: "t1" };
const tr = (key: string, name: string) => ({ key, name, toState: key, formVersionId: null, hasChecks: false, hasPreCalls: false });
const detail = (statuses: unknown[], startable?: string[]) =>
  ({ columns: [{ id: "c1", key: "s1", label: "Stage" }, { id: "c2", key: "s2", label: "Review" }], access: { columns: {}, startable }, statuses }) as unknown as RowDetailDTO;
const wf = (statusColumnId: string, extra: Partial<TableWorkflowDTO> = {}) =>
  ({ statusColumnId, workflowId: `w-${statusColumnId}`, startPolicy: "manual", restartPolicy: "never", ...extra }) as TableWorkflowDTO;

describe("headerActions", () => {
  test("a running run offers its available transitions, in order", () => {
    const d = detail([{ statusColumnId: "c1", state: "draft", run, runs: [run], available: [tr("approve", "Approve"), tr("reject", "Reject")] }]);
    const a = headerActions(d, [wf("c1")]);
    assert.deepEqual(a.map((x) => [x.kind, x.label]), [["transition", "Approve"], ["transition", "Reject"]]);
  });
  test("no run and a manual start policy offers Start", () => {
    const d = detail([{ statusColumnId: "c1", state: null, run: null, runs: [], available: [] }]);
    assert.deepEqual(headerActions(d, [wf("c1")]).map((x) => [x.kind, x.label]), [["start", "Start"]]);
  });
  test("Start is not offered when the caller cannot start the workflow", () => {
    const d = detail([{ statusColumnId: "c1", state: null, run: null, runs: [], available: [] }], []);
    assert.deepEqual(headerActions(d, [wf("c1")]), []);
  });
  test("with two status columns each label names its column", () => {
    const d = detail([
      { statusColumnId: "c1", state: "a", run, runs: [run], available: [tr("go", "Go")] },
      { statusColumnId: "c2", state: null, run: null, runs: [], available: [] },
    ]);
    assert.deepEqual(headerActions(d, [wf("c1"), wf("c2")]).map((x) => x.label), ["Go (Stage)", "Start (Review)"]);
  });
  test("a hidden column offers nothing", () => {
    const d = detail([{ statusColumnId: "c1", state: null, run: null, runs: [], available: [] }]);
    d.access.columns = { s1: "hidden" };
    assert.deepEqual(headerActions(d, [wf("c1")]), []);
  });
});
