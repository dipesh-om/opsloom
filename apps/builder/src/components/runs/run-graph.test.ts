import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { WorkflowVersionDTO } from "@wb/types";
import { graphCandidates, graphCaption, neededKeys, pickGraph } from "./run-graph.ts";

const v = (id: string, version: number, status: WorkflowVersionDTO["status"]): Pick<WorkflowVersionDTO, "id" | "version" | "status"> => ({ id, version, status });

describe("[builder-ui] the graph a run is drawn on", () => {
  test("the published version first, then archived ones newest first; a draft never ran", () => {
    const ids = graphCandidates([v("d", 4, "draft"), v("a1", 1, "archived"), v("p", 3, "published"), v("a2", 2, "archived")]).map((x) => x.id);
    assert.deepEqual(ids, ["p", "a2", "a1"]);
  });

  test("at most three candidates are looked at", () => {
    const list = [v("p", 5, "published"), v("a4", 4, "archived"), v("a3", 3, "archived"), v("a2", 2, "archived"), v("a1", 1, "archived")];
    assert.equal(graphCandidates(list).length, 3);
  });

  test("no versions, no candidates", () => {
    assert.deepEqual(graphCandidates([]), []);
  });

  test("what a graph must contain: the states and the transitions the run went through", () => {
    const need = neededKeys(
      [
        { kind: "start", transitionKey: null, fromState: null, toState: { key: "start", name: "Start" } },
        { kind: "transition", transitionKey: "go", fromState: { key: "start", name: "S" }, toState: { key: "review", name: "R" } },
        { kind: "cancel", transitionKey: null, fromState: { key: "review", name: "R" }, toState: null },
      ],
      { key: "review", name: "Review" },
    );
    assert.deepEqual([...need.states].sort(), ["review", "start"]);
    assert.deepEqual([...need.transitions], ["go"]);
  });

  const g = (versionId: string, version: number, states: string[], transitions: [string, string, string][] = []) => ({
    versionId,
    version,
    stateKeys: states,
    transitions: transitions.map(([key, from, to]) => ({ key, from, to })),
  });
  const need = (states: string[], transitions: string[] = []) => ({ states: new Set(states), transitions: new Set(transitions) });

  test("one graph covers the run: it is drawn, with its version", () => {
    const r = pickGraph([g("p", 2, ["start", "done"]), g("a1", 1, ["start", "review", "done"], [["go", "start", "review"]])], need(["start", "review"], ["go"]));
    assert.deepEqual(r, { kind: "ok", versionId: "a1", version: 1 });
  });

  test("a traversed transition the graph does not have rules it out", () => {
    const r = pickGraph([g("p", 2, ["start", "review"], [["other", "start", "review"]])], need(["start", "review"], ["go"]));
    assert.deepEqual(r, { kind: "none" });
  });

  test("several versions that are the same graph: any one is right, the newest candidate is used", () => {
    const t: [string, string, string][] = [["go", "start", "review"]];
    const r = pickGraph([g("p", 3, ["start", "review"], t), g("a", 2, ["review", "start"], t)], need(["start"], ["go"]));
    assert.deepEqual(r, { kind: "ok", versionId: "p", version: 3 });
  });

  test("several versions that differ and all fit: no graph, a notice instead (which one ran is unknown)", () => {
    const r = pickGraph([g("p", 3, ["start", "review"], [["go", "start", "review"]]), g("a", 2, ["start", "review", "extra"], [["go", "start", "review"]])], need(["start"], ["go"]));
    assert.deepEqual(r, { kind: "ambiguous" });
  });

  test("none covers, or no candidates: nothing is drawn rather than a wrong graph", () => {
    assert.deepEqual(pickGraph([g("p", 1, ["start"])], need(["ghost"])), { kind: "none" });
    assert.deepEqual(pickGraph([], need(["start"])), { kind: "none" });
  });

  test("a run with nothing seen yet fits any single candidate", () => {
    assert.deepEqual(pickGraph([g("p", 1, ["start"])], need([])), { kind: "ok", versionId: "p", version: 1 });
  });

  test("the caption says the version is a guess", () => {
    assert.equal(graphCaption(4), "Drawn on version 4 (the run's version isn't known)");
  });
});
