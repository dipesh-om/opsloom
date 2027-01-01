import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isTableShape, padTo } from "./table-shape.ts";

const ok = { hitPolicy: "first", inputs: [{ name: "a", expr: 1 }], outputs: [{ name: "o", type: "text" }], rows: [{ tests: [null], outputs: ["x"] }], default: null };

describe("[rules] decision table shape", () => {
  test("accepts a table", () => {
    assert.ok(isTableShape(ok));
    assert.ok(isTableShape({ ...ok, default: ["y"] }));
    assert.ok(isTableShape({ ...ok, default: undefined }));
    assert.ok(isTableShape({ ...ok, rows: [] }));
  });
  test("rejects malformed bodies", () => {
    for (const b of [null, 1, [], {}, { ...ok, inputs: [null] }, { ...ok, outputs: [null] }, { ...ok, inputs: [{}] }, { ...ok, outputs: [{ name: 1 }] },
      { ...ok, rows: [{}] }, { ...ok, rows: [1] }, { ...ok, rows: [null] }, { ...ok, rows: [{ tests: [], outputs: 1 }] }, { ...ok, rows: [{ tests: [5], outputs: [] }] }, { ...ok, rows: [{ tests: ["s"], outputs: [] }] }, { ...ok, default: "x" }, { ...ok, default: {} }]) {
      assert.ok(!isTableShape(b), JSON.stringify(b));
    }
  });
  test("padTo", () => {
    assert.deepEqual(padTo([1], 3, 0), [1, 0, 0]);
    assert.deepEqual(padTo([1, 2, 3], 2, 0), [1, 2, 3]);
  });
});
