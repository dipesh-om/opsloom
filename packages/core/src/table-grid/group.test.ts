import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { groupableType, groupClause, groupedTotal, initialOpenGroups, orderGroups, withGroupClause } from "./group.ts";
import { cols } from "./fixtures.test-helpers.ts";

const col = (key: string) => cols.find((c) => c.key === key)!;

describe("[ops-ui] group by", () => {
  test("list-kind columns can be grouped, free-form and multi-value ones cannot", () => {
    for (const t of ["single_select", "status", "member", "link", "checkbox", "created_by", "updated_by"]) assert.equal(groupableType(t), true, t);
    for (const t of ["text", "number", "multi_select", "file", "date", "long_text", "no_such_type"]) assert.equal(groupableType(t), false, t);
  });

  test("a group's rows are the column's clause for its value", () => {
    assert.deepEqual(groupClause(col("stage"), "a"), { column: "stage", op: "in", value: ["a"] });
    assert.deepEqual(groupClause(col("stage"), null), { column: "stage", op: "is_empty" });
    assert.deepEqual(groupClause(col("paid"), true), { column: "paid", op: "is_true" });
    assert.deepEqual(groupClause(col("paid"), false), { column: "paid", op: "is_false" });
  });

  test("a group-by click only appends a top-level clause: it never edits an OR-group", () => {
    const orGroup = { any: [{ column: "stage", op: "in" as const, value: ["a"] }, { column: "paid", op: "is_true" as const }] };
    const before = JSON.stringify([orGroup]);
    const next = withGroupClause([orGroup], groupClause(col("stage"), "b"));
    assert.deepEqual(next, [orGroup, { column: "stage", op: "in", value: ["b"] }]);
    assert.equal(next[0], orGroup);
    assert.equal(JSON.stringify([orGroup]), before);
  });

  test("few groups start open, many start closed", () => {
    const keys = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`);
    assert.deepEqual(initialOpenGroups(["a", "b"]), ["a", "b"]);
    assert.deepEqual(initialOpenGroups(keys(8)), keys(8));
    assert.deepEqual(initialOpenGroups(keys(9)), []);
    assert.deepEqual(initialOpenGroups([]), []);
  });

  test("groups follow a descending sort on the grouped column, and no other sort", () => {
    const g = ["Low", "Normal", "High"];
    assert.deepEqual(orderGroups(g, [{ column: "priority", dir: "desc" }], "priority"), ["High", "Normal", "Low"]);
    assert.deepEqual(orderGroups(g, [{ column: "priority", dir: "asc" }], "priority"), g);
    assert.deepEqual(orderGroups(g, [{ column: "title", dir: "desc" }], "priority"), g);
    assert.deepEqual(orderGroups(g, [{ column: "title", dir: "asc" }, { column: "priority", dir: "desc" }], "priority"), ["High", "Normal", "Low"]);
    assert.deepEqual(orderGroups(g, [], "priority"), g);
    assert.notEqual(orderGroups(g, [], "priority"), g); // always a copy
  });

  test("a grouped list's total is the sum of its groups, and an estimate when groups are missing", () => {
    assert.deepEqual(groupedTotal([{ count: 2 }, { count: 1 }, { count: 1 }, { count: 1 }], false), { total: 5, estimate: false });
    assert.deepEqual(groupedTotal([{ count: 3 }], true), { total: 3, estimate: true });
    assert.deepEqual(groupedTotal(Array.from({ length: 200 }, () => ({ count: 1 })), false), { total: 200, estimate: true });
    assert.deepEqual(groupedTotal([], false), { total: 0, estimate: false });
    assert.equal(groupedTotal([], true), null); // a timed-out count shows nothing, not "about 0 rows"
  });
});
