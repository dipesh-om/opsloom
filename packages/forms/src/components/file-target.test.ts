import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileTarget, type FormFiles } from "./file-target.ts";

const files: FormFiles = { tableId: "T", rowId: "R", persisted: false, columnIdOf: (k) => ({ docs: "C-docs" })[k as "docs"] };

describe("[forms] fileTarget", () => {
  test("a bound field resolves to the table, the pre-allocated row id and the column id", () => {
    assert.deepEqual(fileTarget(files, { column: "docs" }), { tableId: "T", rowId: "R", columnId: "C-docs", persisted: false });
  });
  test("no host target, an unbound field or an unknown column cannot upload", () => {
    assert.equal(fileTarget(null, { column: "docs" }), null);
    assert.equal(fileTarget(undefined, { column: "docs" }), null);
    assert.equal(fileTarget(files, {}), null);
    assert.equal(fileTarget(files, { column: "nope" }), null);
  });
});
