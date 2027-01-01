import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { nextFreePosition } from "./free-position.ts";

describe("[builder-ui] where the next state goes", () => {
  test("the next state goes to the right of the right-most one", () => {
    assert.deepEqual(nextFreePosition([]), { x: 0, y: 0 });
    assert.deepEqual(nextFreePosition([{ position: { x: 0, y: 40 } }, { position: { x: 480, y: 120 } }, { position: null }]), { x: 720, y: 120 });
  });

  test("states with no position are ignored; with none placed the first goes at the origin", () => {
    assert.deepEqual(nextFreePosition([{ position: null }, { position: null }]), { x: 0, y: 0 });
  });
});
