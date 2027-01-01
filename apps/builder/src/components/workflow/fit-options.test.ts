import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FIT_FLOOR, fitFor, fitsAtFloor } from "./fit-options.ts";

describe("[builder-ui] how far the canvas zooms out to fit", () => {
  test("every graph size fits down to 0.65 and no lower", () => {
    for (const n of [0, 5, 9, 40]) assert.deepEqual(fitFor(n), { padding: 0.08, minZoom: 0.65, maxZoom: 1.1 });
    assert.equal(FIT_FLOOR, 0.65);
  });

  test("a graph fits when it is narrower than the canvas at the floor, with a margin each side", () => {
    assert.equal(fitsAtFloor(900, 700), true); // 585 + 48 <= 700
    assert.equal(fitsAtFloor(1000, 624), false); // 650 + 48 > 624: the palette must give its width back
    assert.equal(fitsAtFloor(1000, 824), true);
  });
});
