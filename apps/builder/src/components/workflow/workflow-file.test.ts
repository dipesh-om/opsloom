import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { exportFileName, MAX_IMPORT_BYTES, parseImportText } from "./workflow-file.ts";

describe("[builder-ui] workflow export files", () => {
  test("file name is safe and carries the version", () => {
    assert.equal(exportFileName("purchase_request", 3), "purchase_request-v3.workflow.json");
    assert.equal(exportFileName("a/b c", 1), "a_b_c-v1.workflow.json");
    assert.equal(exportFileName("", 2), "workflow-v2.workflow.json");
  });
  test("parse accepts an export and reads its key and name", () => {
    const r = parseImportText(JSON.stringify({ format: "wb.workflow", formatVersion: 1, workflow: { key: "k", name: "N" } }));
    assert.ok(r.ok && r.key === "k" && r.name === "N");
  });
  test("parse refuses non-JSON, other shapes, other versions and big files", () => {
    assert.deepEqual(parseImportText("nope"), { ok: false, error: "This is not a JSON file." });
    assert.equal(parseImportText("[]").ok, false);
    assert.deepEqual(parseImportText(JSON.stringify({ format: "x" })), { ok: false, error: "This is not a workflow export." });
    assert.equal(parseImportText(JSON.stringify({ format: "wb.workflow", formatVersion: 2 })).ok, false);
    assert.deepEqual(parseImportText("{}", MAX_IMPORT_BYTES + 1), { ok: false, error: "This file is larger than 5 MB." });
  });
});
