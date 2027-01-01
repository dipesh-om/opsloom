import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canResize, planResize } from "./resize.ts";

describe("[ops-ui] photo resize plan", () => {
  test("images within the longest-edge limit are left alone", () => {
    assert.equal(planResize(1600, 1200, 2048), null);
    assert.equal(planResize(2048, 2048, 2048), null);
  });
  test("larger images scale to the limit, keeping the aspect ratio", () => {
    assert.deepEqual(planResize(4000, 3000, 2000), { width: 2000, height: 1500 });
    assert.deepEqual(planResize(3000, 4000, 2000), { width: 1500, height: 2000 });
  });
  test("never produces a zero edge and ignores bad sizes", () => {
    assert.deepEqual(planResize(10000, 1, 2000), { width: 2000, height: 1 });
    assert.equal(planResize(0, 100, 2000), null);
    assert.equal(planResize(Number.NaN, 100, 2000), null);
  });
  test("only jpeg, png and webp are resized; HEIC/HEIF go up as-is", () => {
    assert.equal(canResize("image/jpeg"), true);
    assert.equal(canResize("image/png"), true);
    assert.equal(canResize("image/webp"), true);
    assert.equal(canResize("image/heic"), false);
    assert.equal(canResize("image/heif"), false);
    assert.equal(canResize("application/pdf"), false);
  });
});
