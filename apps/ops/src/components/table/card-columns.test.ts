import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO } from "@wb/types";
import { pickCardColumns } from "./card-columns.ts";

const col = (id: string, type: ColumnDTO["type"], position: number, extra: Partial<ColumnDTO> = {}) =>
  ({ id, key: id, label: id, type, position, hidden: false, ...extra }) as ColumnDTO;

describe("pickCardColumns", () => {
  const columns = [
    col("no", "auto_number", 0),
    col("reg", "text", 1),
    col("notes", "long_text", 2),
    col("stage", "status", 3),
    col("owner", "member", 4),
    col("city", "text", 5),
    col("km", "number", 6),
    col("seen", "datetime", 7),
    col("when", "created_at", 8),
  ];

  test("title column, status pill and the first three plain columns", () => {
    const r = pickCardColumns(columns, "reg");
    assert.equal(r.title?.id, "reg");
    assert.equal(r.status?.id, "stage");
    assert.deepEqual(r.fields.map((c) => c.id), ["owner", "city", "km"]);
  });

  test("without a title column the record number heads the card", () => {
    const r = pickCardColumns(columns, null);
    assert.equal(r.title?.id, "no");
    assert.deepEqual(r.fields.map((c) => c.id), ["reg", "owner", "city"]);
  });

  test("hidden columns are left out", () => {
    const r = pickCardColumns([col("a", "auto_number", 0), col("b", "text", 1, { hidden: true }), col("c", "text", 2)], null);
    assert.deepEqual(r.fields.map((c) => c.id), ["c"]);
  });

  test("link columns are never on a card (a link cell is its own anchor)", () => {
    const cols = [col("no", "auto_number", 0), col("vendor", "link", 1), col("name", "text", 2)];
    const r = pickCardColumns(cols, "vendor");
    assert.equal(r.title?.id, "no");
    assert.deepEqual(r.fields.map((c) => c.id), ["name"]);
  });

  test("no columns: an empty card", () => {
    assert.deepEqual(pickCardColumns([], null), { title: null, status: null, fields: [] });
  });
});
