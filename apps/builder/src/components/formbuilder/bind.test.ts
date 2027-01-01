import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO, ColumnType, FormDefinition } from "@wb/types";
import { boundColumn, canLoosen, COLUMN_FIELD_TYPE, fieldFromColumn, isBindable, isRunLocal, looseningRules, submissionTypes } from "./bind.ts";

const col = (key: string, type: ColumnType, extra: Partial<ColumnDTO> = {}): ColumnDTO => ({
  id: `id-${key}`, tableId: "t", key, label: key, type, position: 0, required: false, unique: false, defaultValue: null,
  options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null,
  statusWorkflowId: null, deletedAt: null, indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false, ...extra,
});

const def = (fields: FormDefinition["sections"][number]["fields"]): FormDefinition => ({
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "Section 1", description: null, columns: 1, visible_if: null, fields }],
  actions: [],
});

describe("[builder-ui] column-bound fields", () => {
  test("maps every bindable column type", () => {
    for (const [t, f] of Object.entries(COLUMN_FIELD_TYPE)) assert.equal(fieldFromColumn(col("k", t as ColumnType))!.type, f);
  });
  test("status and system columns are not bindable", () => {
    assert.equal(fieldFromColumn(col("s", "status")), null);
    assert.equal(fieldFromColumn(col("row_no", "auto_number")), null);
    assert.equal(fieldFromColumn(col("created_at", "created_at", { isSystem: true })), null);
    assert.equal(fieldFromColumn(col("gone", "text", { deletedAt: "2026-01-01" })), null);
    assert.equal(isBindable(col("x", "text", { isSystem: true })), false);
    assert.equal(isBindable(col("x", "text")), true);
  });
  test("bound fields inherit key, label and required", () =>
    assert.deepEqual(fieldFromColumn({ ...col("amount", "number"), label: "Amount", required: true }), { key: "amount", column: "amount", type: "number", label: "Amount", required: true }));
  test("a required column cannot be loosened", () => {
    assert.equal(canLoosen({ key: "a", type: "number", column: "a", required: true }, { ...col("a", "number"), required: true }, "required"), false);
    assert.equal(canLoosen({ key: "a", type: "number", column: "a" }, col("a", "number"), "required"), true);
  });
  test("rules are loosened only when the column keeps none of its own", () => {
    const f = { key: "a", type: "number" as const, column: "a" };
    assert.equal(canLoosen(f, col("a", "number"), "rules"), true);
    assert.equal(canLoosen(f, col("a", "number", { rules: { min: 5 } }), "rules"), false);
  });
  test("field rules looser than the column's are reported, tighter ones are not", () => {
    const c = col("a", "number", { rules: { min: 5, max: 100, integer: true } });
    assert.deepEqual(looseningRules({ key: "a", type: "number", column: "a", rules: { min: 10, max: 50 } }, c), []);
    assert.deepEqual(looseningRules({ key: "a", type: "number", column: "a", rules: { min: 1, max: 500, integer: false } }, c), ["min", "max", "integer"]);
  });
  test("numeric strings are compared as numbers; non-numeric rules against a constrained column are loosening", () => {
    const c = col("a", "number", { rules: { min: 5, max: 100 } });
    const f = (rules: Record<string, unknown>) => ({ key: "a", type: "number" as const, column: "a", rules });
    assert.deepEqual(looseningRules(f({ min: "10", max: "50" }), c), []);
    assert.deepEqual(looseningRules(f({ min: "1", max: "500" }), c), ["min", "max"]);
    assert.deepEqual(looseningRules(f({ min: "abc", max: "0x10" }), c), ["min", "max"]);
    assert.deepEqual(looseningRules(f({ min: "abc" }), col("a", "number")), []);
  });
  test("run-local fields are those without a column that carry a value", () => {
    assert.equal(isRunLocal({ key: "n", type: "text" }), true);
    assert.equal(isRunLocal({ key: "n", type: "text", column: "n" }), false);
    assert.equal(isRunLocal({ key: "d", type: "display" }), false);
  });
  test("the Types panel merges bound columns and run-local fields", () => {
    const columns = [col("amount", "number"), col("name", "text", { required: true })];
    const ts = submissionTypes(
      def([
        { key: "amount", column: "amount", type: "number" },
        { key: "name", column: "name", type: "text" },
        { key: "note", type: "text", required: true },
        { key: "ghost", column: "deleted_col", type: "text" },
      ]),
      columns,
    );
    assert.match(ts, /export interface Submission/);
    assert.match(ts, /amount: number/);
    assert.match(ts, /name: string;/);
    assert.match(ts, /note: string;/);
    assert.doesNotMatch(ts, /ghost/);
  });
  test("a field can tighten a column to required in the types", () => {
    const ts = submissionTypes(def([{ key: "amount", column: "amount", type: "number", required: true }]), [col("amount", "number")]);
    assert.match(ts, /amount: number;/);
    assert.equal(boundColumn({ key: "amount", column: "amount", type: "number" }, [col("amount", "number", { deletedAt: "x" })]), undefined);
  });
});
