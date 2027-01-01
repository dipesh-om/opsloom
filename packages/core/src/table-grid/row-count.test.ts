import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { rowCountLabel } from "./row-count.ts";

describe("[ops-ui] toolbar row count", () => {
  test("singular, plural and thousands separators", () => {
    assert.equal(rowCountLabel(0), "0 rows");
    assert.equal(rowCountLabel(1), "1 row");
    assert.equal(rowCountLabel(1204), "1,204 rows");
  });
  test("an estimate says about; an unknown total shows nothing", () => {
    assert.equal(rowCountLabel(10000, true), "about 10,000 rows");
    assert.equal(rowCountLabel(undefined), null);
    assert.equal(rowCountLabel(null), null);
    assert.equal(rowCountLabel(-1), null);
  });
});
