import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { columnsGate } from "./bound-definition.ts";

describe("[ops-ui] columnsGate (a form bound to its table's columns)", () => {
  const base = { tableId: "t1", hasColumns: false, isError: false, isFetching: true };
  test("a standalone run has nothing to wait for", () => assert.equal(columnsGate({ ...base, tableId: "" }), "none"));
  test("waiting for the columns is loading", () => assert.equal(columnsGate(base), "loading"));
  test("columns in hand are ready, even while a refresh runs or after an earlier failure", () => {
    assert.equal(columnsGate({ ...base, hasColumns: true }), "ready");
    assert.equal(columnsGate({ ...base, hasColumns: true, isError: true }), "ready");
  });
  test("a failed request is an error, not a spinner (403 or aborted)", () => assert.equal(columnsGate({ ...base, isError: true, isFetching: false }), "error"));
  test("a retry under way after a failure is loading again, then error if it fails again", () => {
    assert.equal(columnsGate({ ...base, isError: true, isFetching: true }), "loading");
    assert.equal(columnsGate({ ...base, isError: true, isFetching: false }), "error");
  });
});
