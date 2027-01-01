import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO } from "@wb/types";
import { cardSortLabel, cardSortOptions, cardSortView, chooseSortDirection, chooseSortField, extraKeysNote } from "./card-sort.ts";

const col = (key: string, type: ColumnDTO["type"]) => ({ id: key, key, label: key, type, position: 0, hidden: false }) as ColumnDTO;

describe("cardSortOptions", () => {
  const all = [col("name", "text"), col("amount", "number"), col("doc", "file"), col("stage", "status"), col("secret", "number")];
  test("only the columns the server can sort by", () => {
    assert.deepEqual(cardSortOptions(all, { columns: {} }).map((c) => c.key), ["name", "amount", "stage", "secret"]);
  });
  test("a column hidden by permission is never offered", () => {
    assert.deepEqual(cardSortOptions(all, { columns: { secret: "hidden" } }).map((c) => c.key), ["name", "amount", "stage"]);
  });
  test("nothing is offered before the access is known", () => {
    assert.deepEqual(cardSortOptions(all, undefined), []);
  });
});

describe("cardSortLabel", () => {
  const cols = [col("amount", "number")];
  test("the closed button names the field and direction, or just Sort", () => {
    assert.equal(cardSortLabel([], cols), "Sort");
    assert.equal(cardSortLabel([{ column: "amount", dir: "desc" }], cols), "Sort: amount, descending");
    assert.equal(cardSortLabel([{ column: "gone", dir: "asc" }], cols), "Sort: gone, ascending");
  });
});

describe("cardSortView", () => {
  test("no sort: no field, ascending, nothing more", () => {
    assert.deepEqual(cardSortView([]), { column: null, dir: "asc", more: 0 });
  });
  test("the first key leads and the rest are counted", () => {
    const v = cardSortView([{ column: "amount", dir: "desc" }, { column: "name", dir: "asc" }, { column: "stage", dir: "asc" }]);
    assert.deepEqual(v, { column: "amount", dir: "desc", more: 2 });
  });
});

describe("chooseSortField", () => {
  test("a field replaces every key and keeps the direction of the first", () => {
    const r = chooseSortField([{ column: "amount", dir: "desc" }, { column: "name", dir: "asc" }], "stage");
    assert.deepEqual(r, [{ column: "stage", dir: "desc" }]);
  });
  test("a field on an unsorted list starts ascending", () => {
    assert.deepEqual(chooseSortField([], "name"), [{ column: "name", dir: "asc" }]);
  });
  test("None clears the sort", () => {
    assert.deepEqual(chooseSortField([{ column: "amount", dir: "desc" }], null), []);
  });
});

describe("chooseSortDirection", () => {
  test("flips the first key and leaves the others as they were", () => {
    const r = chooseSortDirection([{ column: "amount", dir: "asc" }, { column: "name", dir: "desc" }], "desc");
    assert.deepEqual(r, [{ column: "amount", dir: "desc" }, { column: "name", dir: "desc" }]);
  });
  test("without a field there is nothing to flip", () => {
    assert.deepEqual(chooseSortDirection([], "desc"), []);
  });
});

describe("extraKeysNote", () => {
  test("names how many more keys there are", () => {
    assert.equal(extraKeysNote(0), null);
    assert.equal(extraKeysNote(1), "and 1 more, set on a wider screen");
    assert.equal(extraKeysNote(2), "and 2 more, set on a wider screen");
  });
});
