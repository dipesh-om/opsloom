import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { describeLineage, startedByLabel } from "./lineage.ts";

describe("[builder-ui] run lineage", () => {
  test("a root run has no parent and no separate root link", () => {
    const l = describeLineage("r1", { parentRunId: null, rootRunId: "r1", depth: 0 });
    assert.deepEqual(l, { isRoot: true, parentRunId: null, rootRunId: null, depth: 0, label: "Started directly" });
  });

  test("a missing root id also reads as a root run", () => {
    assert.equal(describeLineage("r1", { parentRunId: null, rootRunId: null, depth: 0 }).isRoot, true);
  });

  test("a child links to its parent and to the root when they differ", () => {
    const l = describeLineage("r3", { parentRunId: "r2", rootRunId: "r1", depth: 2 });
    assert.deepEqual(l, { isRoot: false, parentRunId: "r2", rootRunId: "r1", depth: 2, label: "Started by another run, 2 levels deep" });
  });

  test("a direct child of the root does not repeat the root link", () => {
    const l = describeLineage("r2", { parentRunId: "r1", rootRunId: "r1", depth: 1 });
    assert.equal(l.rootRunId, null);
    assert.equal(l.parentRunId, "r1");
    assert.equal(l.label, "Started by another run, 1 level deep");
  });

  test("who started it", () => {
    assert.equal(startedByLabel(null, "me"), "System, an emitter or an initiator");
    assert.equal(startedByLabel("me", "me"), "You");
    assert.equal(startedByLabel("0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", "me"), "A member (0198a1b2)");
  });
});
