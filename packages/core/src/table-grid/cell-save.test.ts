import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type ErrorCode, type ListRowsResult, type RowDTO } from "@wb/types";
import { cellErrorFrom, createErrorsFrom, isEmptyValue, isoToLocalInput, keepNewerRows, localInputToIso, parseNumberInput } from "./cell-save.ts";

const httpErr = (status: number, code: ErrorCode, details?: unknown) => new PlatformHttpError(status, code, `msg ${code}`, details);
const row = { id: "r1", version: 4, values: { name: "theirs" } } as unknown as RowDTO;

describe("[ops-ui] cell error mapping", () => {
  test("invalid_values → the column's message", () =>
    assert.deepEqual(cellErrorFrom(httpErr(422, "invalid_values", { errors: { email: "Invalid email" } }), "email"), { kind: "invalid", message: "Invalid email" }));
  test("invalid_values for another column still explains the failure", () =>
    assert.equal(cellErrorFrom(httpErr(422, "invalid_values", { errors: { other: "Bad" } }), "email")!.message, "Bad"));
  test("version_conflict carries the current row", () => {
    const e = cellErrorFrom(httpErr(409, "version_conflict", { current: row }), "name")!;
    assert.equal(e.kind, "conflict");
    assert.equal(e.current, row);
  });
  test("column_read_only, state_locked, schema_changed", () => {
    assert.equal(cellErrorFrom(httpErr(403, "column_read_only"), "x")!.message, "Read-only for your role");
    assert.equal(cellErrorFrom(httpErr(403, "state_locked"), "x")!.message, "Locked in the current state");
    assert.equal(cellErrorFrom(httpErr(409, "schema_changed"), "x")!.kind, "schema");
  });
  test("other failures keep the server message; no error is null", () => {
    assert.deepEqual(cellErrorFrom(httpErr(403, "row_scope"), "x"), { kind: "other", message: "msg row_scope" });
    assert.equal(cellErrorFrom(new Error("boom"), "x")!.message, "boom");
    assert.equal(cellErrorFrom(null, "x"), null);
  });
});

describe("[ops-ui] editor input parsing", () => {
  test("numbers accept thousands separators", () => {
    assert.equal(parseNumberInput("1,234.5"), 1234.5);
    assert.equal(parseNumberInput(" 42 "), 42);
    assert.equal(parseNumberInput("-0.5"), -0.5);
    assert.equal(parseNumberInput(""), null);
    assert.equal(parseNumberInput("12,34"), undefined);
    assert.equal(parseNumberInput("abc"), undefined);
    assert.equal(parseNumberInput("0x1F"), undefined);
    assert.equal(parseNumberInput("1e5"), undefined);
    assert.equal(parseNumberInput("."), undefined);
  });
  test("local datetime ↔ ISO round-trips in the running zone", () => {
    const iso = localInputToIso("2026-09-27T14:30")!;
    assert.equal(isoToLocalInput(iso), "2026-09-27T14:30");
    assert.equal(localInputToIso(""), null);
    assert.equal(isoToLocalInput(null), "");
  });
});

describe("[ops-ui] refetch never rolls a row back", () => {
  const r = (id: string, version: number) => ({ id, version, values: {} }) as unknown as RowDTO;
  const data = (...rows: RowDTO[]) => ({ pages: [{ rows } as ListRowsResult], pageParams: [null] });
  test("a cached row with a higher version wins over a stale refetch", () => {
    const merged = keepNewerRows(data(r("a", 5), r("b", 1)), data(r("a", 4), r("b", 1)));
    assert.equal(merged.pages[0]!.rows[0]!.version, 5);
  });
  test("newer server rows and unknown rows are taken; nothing cached is a no-op", () => {
    const next = data(r("a", 6), r("c", 1));
    assert.equal(keepNewerRows(data(r("a", 5)), next), next);
    assert.equal(keepNewerRows(undefined, next), next);
  });
});

describe("[ops-ui] create error mapping", () => {
  test("invalid_values gives errors by column key", () =>
    assert.deepEqual(createErrorsFrom(httpErr(422, "invalid_values", { errors: { name: "Required", email: "Invalid email" } })), {
      fields: { name: "Required", email: "Invalid email" },
      message: null,
      code: "invalid_values",
    }));
  test("invalid_form gives errors by field path", () =>
    assert.deepEqual(createErrorsFrom(httpErr(422, "invalid_form", { errors: { "a.b": "Bad" } })), { fields: { "a.b": "Bad" }, message: null, code: "invalid_form" }));
  test("an error without a column (_value) becomes the form message", () =>
    assert.deepEqual(createErrorsFrom(httpErr(422, "invalid_values", { errors: { _value: "Number is too large" } })), {
      fields: {},
      message: "Number is too large",
      code: "invalid_values",
    }));
  test("other failures are a message; read-only and schema changes are worded", () => {
    assert.deepEqual(createErrorsFrom(httpErr(403, "forbidden")), { fields: {}, message: "msg forbidden", code: "forbidden" });
    assert.equal(createErrorsFrom(httpErr(409, "schema_changed")).message, "Columns changed, try again");
    assert.equal(createErrorsFrom(httpErr(409, "schema_changed")).code, "schema_changed");
    assert.equal(createErrorsFrom(new Error("boom")).message, "boom");
  });
});

describe("[ops-ui] empty values", () => {
  test("null, blank text, empty lists are empty; false and 0 are not", () => {
    for (const v of [null, undefined, "", [] as unknown[]]) assert.equal(isEmptyValue(v), true);
    for (const v of [false, 0, "x", ["a"]]) assert.equal(isEmptyValue(v), false);
  });
});
