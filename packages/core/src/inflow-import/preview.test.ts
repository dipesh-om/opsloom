import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SyncPreviewDTOSchema, SyncPreviewRequestSchema, type SyncPreviewDTO } from "@wb/types";
import { cellText, NOTHING_WRITTEN, parseSample, previewColumns, previewRequest, previewSummary } from "./preview.ts";

const dto = (): SyncPreviewDTO => ({
  rows: [
    { source: { id: 1 }, values: { name: "Acme", amount: 10 }, errors: {}, skipped: false },
    { source: { id: 2 }, values: { name: "Bad" }, errors: { amount: "Expected a number" }, skipped: false },
    { source: { id: 3 }, values: {}, errors: {}, skipped: true },
  ],
  recordSchema: null,
});
const cols = [
  { key: "external_id", label: "External id" },
  { key: "name", label: "Name" },
  { key: "amount", label: "Amount" },
];

describe("[builder-ui] sync preview", () => {
  test("the fixture is a valid frozen SyncPreviewDTO", () => assert.equal(SyncPreviewDTOSchema.safeParse(dto()).success, true));

  test("a request for a saved sync sends no body fields; an unsaved draft goes as overrides; a csv file as csvPath", () => {
    assert.deepEqual(previewRequest({}), {});
    assert.deepEqual(previewRequest({ overrides: { mode: "full" } }), { overrides: { mode: "full" } });
    assert.deepEqual(previewRequest({ csvPath: "ws/s/x.csv" }), { csvPath: "ws/s/x.csv" });
    for (const r of [previewRequest({}), previewRequest({ overrides: { mode: "full", onDelete: "keep" } }), previewRequest({ csvPath: "p" })]) assert.equal(SyncPreviewRequestSchema.safeParse(r).success, true);
  });

  test("an empty overrides object is not sent", () => assert.deepEqual(previewRequest({ overrides: {} }), {}));

  test("the summary counts rows, skipped rows and rows with cell errors", () => {
    assert.deepEqual(previewSummary(dto()), { rows: 3, skipped: 1, withErrors: 1, cellErrors: 1, ok: 1 });
    assert.deepEqual(previewSummary({ rows: [], recordSchema: null }), { rows: 0, skipped: 0, withErrors: 0, cellErrors: 0, ok: 0 });
  });

  test("columns follow the table's order and include only columns the preview mentions (hidden ones are stripped by the server)", () => {
    assert.deepEqual(previewColumns(dto(), cols).map((c) => c.key), ["name", "amount"]);
  });

  test("a key the table does not list is still shown, after the known ones, under its key", () => {
    const d = dto();
    d.rows[0]!.values.extra_thing = 1;
    assert.deepEqual(previewColumns(d, cols).map((c) => [c.key, c.label]), [
      ["name", "Name"],
      ["amount", "Amount"],
      ["extra_thing", "extra_thing"],
    ]);
  });

  test("cell text: values as text, null and missing as a dash, objects as JSON, long text truncated", () => {
    assert.equal(cellText("Acme"), "Acme");
    assert.equal(cellText(10), "10");
    assert.equal(cellText(false), "false");
    assert.equal(cellText(null), "-");
    assert.equal(cellText(undefined), "-");
    assert.equal(cellText(["a", "b"]), '["a","b"]');
    assert.equal(cellText("x".repeat(500)).length, 121);
    assert.ok(cellText("x".repeat(500)).endsWith("…"));
  });

  test("webhook sample: one object or a list of up to 20 objects, and the request built from it is valid", () => {
    assert.deepEqual(parseSample('{"id":1}'), { ok: true, sample: [{ id: 1 }] });
    assert.deepEqual(parseSample('[{"id":1},{"id":2}]'), { ok: true, sample: [{ id: 1 }, { id: 2 }] });
    for (const bad of ["", "  ", "{", "[]", "[1]", "null", '"x"', "[[1]]", JSON.stringify(Array.from({ length: 21 }, () => ({})))]) assert.equal(parseSample(bad).ok, false, bad);
    const ok = parseSample('[{"id":1}]');
    assert.ok(ok.ok);
    assert.equal(SyncPreviewRequestSchema.safeParse({ sample: ok.sample }).success, true);
  });

  test("the note says it is a dry run that wrote nothing", () => {
    assert.match(NOTHING_WRITTEN, /Nothing was written/);
    assert.match(NOTHING_WRITTEN, /dry run|preview/i);
  });
});
