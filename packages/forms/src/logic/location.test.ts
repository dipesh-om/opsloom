import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateForm } from "./validate.ts";
import { BINDABLE_COLUMN_TYPES, FIELD_TYPE_FOR_COLUMN, fieldTypeSchema } from "./columns.ts";
import type { FormDefinition, FormField } from "./types.ts";

// CE-O4: a form field of type `location` binds to a location column and carries one GPS fix {lat, lng, accuracy, captured_at}.
const def = (fields: FormField[]): FormDefinition =>
  ({ schema_version: 3, settings: {}, sections: [{ id: "s1", fields }] }) as unknown as FormDefinition;
const fix = { lat: 12.9716, lng: 77.5946, accuracy: 15, captured_at: "2026-10-16T10:00:00Z" };
const NOW = new Date("2026-10-16T10:01:00Z");

describe("[forms] location field", () => {
  test("a location column binds to a location field", () => {
    assert.equal(FIELD_TYPE_FOR_COLUMN.location, "location");
    assert.ok(BINDABLE_COLUMN_TYPES.includes("location"));
  });

  test("its value type is the column's object, nullable unless required", () => {
    const opt = fieldTypeSchema({ key: "k", type: "location" } as FormField)!;
    assert.deepEqual(opt.type, ["object", "null"]);
    assert.deepEqual(Object.keys(opt.properties ?? {}).sort(), ["accuracy", "captured_at", "lat", "lng"]);
    assert.equal(fieldTypeSchema({ key: "k", type: "location", required: true } as FormField)!.type, "object");
  });

  test("a valid fix is kept, normalised, and unknown keys are refused", async () => {
    const d = def([{ key: "where", type: "location" }] as FormField[]);
    const ok = await validateForm(d, { where: { ...fix, lat: 12.97160000001 } }, {}, { now: NOW });
    assert.deepEqual(ok.errors, {});
    assert.deepEqual(ok.values, { where: { ...fix, lat: 12.9716, captured_at: "2026-10-16T10:00:00.000Z" } });
    assert.deepEqual((await validateForm(d, { where: { ...fix, extra: 1 } }, {}, { now: NOW })).errors, { where: "Unknown location field extra" });
  });

  test("range, shape and time are checked as on the column", async () => {
    const d = def([{ key: "where", type: "location" }] as FormField[]);
    const bad: [unknown, string][] = [
      [{ ...fix, lat: 91 }, "Latitude must be between -90 and 90"],
      [{ ...fix, lng: -181 }, "Longitude must be between -180 and 180"],
      [{ ...fix, accuracy: -1 }, "Accuracy"],
      ["12.9,77.5", "Expected a location"],
      [[12.9, 77.5], "Expected a location"],
    ];
    for (const [where, msg] of bad) {
      const e = (await validateForm(d, { where }, {}, { now: NOW })).errors.where;
      assert.ok(e?.startsWith(msg), `${JSON.stringify(where)} -> ${e}`);
    }
  });

  test("required means a fix is present; optional may be empty", async () => {
    const req = def([{ key: "where", type: "location", required: true }] as FormField[]);
    assert.deepEqual((await validateForm(req, {}, {}, { now: NOW })).errors, { where: "Required" });
    const opt = def([{ key: "where", type: "location" }] as FormField[]);
    assert.deepEqual((await validateForm(opt, {}, {}, { now: NOW })).errors, {});
  });
});
