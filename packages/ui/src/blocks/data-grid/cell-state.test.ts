import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cellProblem } from "./cell-state.ts";

describe("[builder-ui] grid cell save problems", () => {
  test("no state, pending or empty: no problem", () => {
    assert.equal(cellProblem(undefined), undefined);
    assert.equal(cellProblem({ pending: true }), undefined);
    assert.equal(cellProblem({ error: "" }), undefined);
    assert.equal(cellProblem({ pending: true, error: "Stale" }), undefined);
    assert.equal(cellProblem({ pending: true, conflict: true }), undefined);
  });
  test("an error is its message", () => assert.equal(cellProblem({ error: "Too long" }), "Too long"));
  test("a conflict reads as one", () => assert.equal(cellProblem({ conflict: true }), "Changed by someone else; resolve the edit conflict"));
  test("error wins over conflict", () => assert.equal(cellProblem({ error: "Nope", conflict: true }), "Nope"));
});
