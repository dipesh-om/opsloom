import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canAddKind, nextStateName } from "./add-state.ts";

describe("[builder-ui] adding a state", () => {
  test("a new state is named for its kind, numbered past a clash, and adding twice never repeats a name", () => {
    assert.equal(nextStateName("normal", []), "Step");
    assert.equal(nextStateName("normal", ["Step"]), "Step 2");
    assert.equal(nextStateName("normal", ["Step", "Step 2", "Step 4"]), "Step 3");
    assert.equal(nextStateName("final", ["Step"]), "Done");
    const names: string[] = [];
    for (let i = 0; i < 4; i++) names.push(nextStateName("normal", names));
    assert.deepEqual(names, ["Step", "Step 2", "Step 3", "Step 4"]);
  });

  test("a second Start is refused; every other kind can always be added", () => {
    assert.equal(canAddKind("initial", []), true);
    assert.equal(canAddKind("initial", [{ kind: "initial" }, { kind: "normal" }]), false);
    for (const k of ["normal", "final", "error"] as const) assert.equal(canAddKind(k, [{ kind: "initial" }]), true);
  });
});
