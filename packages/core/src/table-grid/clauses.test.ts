import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FILTER_OPS } from "@wb/types";
import type { ColumnType, FilterClause, FilterOp } from "@wb/types";
import {
  removeGroupAt,
  setGroupAt,
  clauseLabel,
  dayOfRange,
  denormalizeClause,
  defaultClause,
  groupStarters,
  facetRowKey,
  filterOpsFor,
  isCompleteValue,
  normalizeClause,
  opLabel,
  popoverKindFor,
  removeClause,
  replaceClauseAt,
  setColumnClause,
  valueForOp,
} from "./clauses.ts";
import { amount, at, col, due, lab, notes, paid, stage, tags, title, vendor } from "./fixtures.test-helpers.ts";

const a1: FilterClause = { column: "a", op: "eq", value: 1 };
const a2: FilterClause = { column: "a", op: "gt", value: 2 };
const a3: FilterClause = { column: "a", op: "lt", value: 3 };
const b1: FilterClause = { column: "b", op: "is_empty" };

describe("[ops-ui] clauses", () => {
  test("popover kinds per type", () => {
    assert.equal(popoverKindFor("link"), "list");
    assert.equal(popoverKindFor("status"), "list");
    assert.equal(popoverKindFor("member"), "list");
    assert.equal(popoverKindFor("date"), "range");
    assert.equal(popoverKindFor("text"), "text");
    assert.equal(popoverKindFor("multi_select"), "multi");
    assert.equal(popoverKindFor("checkbox"), "checkbox");
    assert.equal(popoverKindFor("file"), "file");
  });

  test("popover kinds cover every column type", () => {
    const expected: Record<ColumnType, string> = {
      text: "text", long_text: "text", email: "text", url: "text", phone: "text", code_sequence: "text",
      number: "range", currency: "range", date: "range", datetime: "range", auto_number: "range", created_at: "range", updated_at: "range",
      single_select: "list", status: "list", member: "list", link: "list", created_by: "list", updated_by: "list",
      multi_select: "multi", checkbox: "checkbox", file: "file", photo_checklist: "file", location: "file", sensitive: "file",
    };
    for (const [type, kind] of Object.entries(expected)) assert.equal(popoverKindFor(type as ColumnType), kind, type);
  });

  test("op labels: dates read as on/after/before, numbers as comparisons", () => {
    assert.equal(opLabel("date", "eq"), "is on");
    assert.equal(opLabel("datetime", "gt"), "is after");
    assert.equal(opLabel("date", "lt"), "is before");
    assert.equal(opLabel("number", "gt"), "is greater than");
    assert.equal(opLabel("number", "eq"), "is");
    assert.equal(opLabel("text", "contains"), "contains");
    assert.equal(opLabel("text", "not_contains"), "does not contain");
    assert.equal(opLabel("single_select", "in"), "is any of");
    assert.equal(opLabel("single_select", "not_in"), "is none of");
    assert.equal(opLabel("multi_select", "has_all"), "has all of");
    assert.equal(opLabel("checkbox", "is_true"), "is checked");
    assert.equal(opLabel("checkbox", "is_false"), "is not checked");
  });

  test("every allowed op of every type has a non-empty label", () => {
    for (const [type, ops] of Object.entries(FILTER_OPS)) for (const op of ops) assert.ok(opLabel(type as ColumnType, op).length > 0, `${type}/${op}`);
  });

  test("clause labels", () => {
    assert.equal(clauseLabel(stage, { column: "stage", op: "in", value: ["a", null] }, lab), "Stage is any of Alpha, (Empty)");
    assert.equal(clauseLabel(due, { column: "due", op: "eq", value: { relative: "last_7_days" } }, lab), "Due is in the last 7 days");
    assert.equal(clauseLabel(amount, { column: "amount", op: "between", value: [10, 20] }, lab), "Amount is between 10 and 20");
  });

  test("relative-date labels", () => {
    const rel = (relative: string, op: FilterOp = "eq") => clauseLabel(due, { column: "due", op, value: { relative } }, lab);
    assert.equal(rel("today"), "Due is today");
    assert.equal(rel("yesterday"), "Due is yesterday");
    assert.equal(rel("last_30_days"), "Due is in the last 30 days");
    assert.equal(rel("this_week"), "Due is this week");
    assert.equal(rel("this_month"), "Due is this month");
    assert.equal(rel("last_month"), "Due is last month");
    assert.equal(rel("this_year", "between"), "Due is this year");
    assert.equal(rel("today", "lt"), "Due is before today");
    assert.equal(rel("this_month", "lte"), "Due is on or before this month");
    assert.equal(rel("last_7_days", "gt"), "Due is after the last 7 days");
    assert.equal(rel("last_30_days", "gte"), "Due is on or after the last 30 days");
    assert.equal(rel("yesterday", "neq"), "Due is not yesterday");
  });

  test("clause labels without a value, and scalar values", () => {
    assert.equal(clauseLabel(notes, { column: "notes", op: "is_empty" }, lab), "Notes is empty");
    assert.equal(clauseLabel(notes, { column: "notes", op: "is_not_empty" }, lab), "Notes is not empty");
    assert.equal(clauseLabel(paid, { column: "paid", op: "is_true" }, lab), "Paid is checked");
    assert.equal(clauseLabel(paid, { column: "paid", op: "is_false" }, lab), "Paid is not checked");
    assert.equal(clauseLabel(title, { column: "title", op: "contains", value: "acme" }, lab), "Title contains acme");
    assert.equal(clauseLabel(due, { column: "due", op: "gt", value: "2026-09-27" }, lab), "Due is after 2026-09-27");
    assert.equal(clauseLabel(tags, { column: "tags", op: "has_none", value: ["x", "y"] }, lab), "Tags has none of x, y");
    assert.equal(clauseLabel(vendor, { column: "vendor", op: "not_in", value: [null] }, lab), "Vendor is none of (Empty)");
  });

  test("defaultClause uses the first allowed op with an empty value", () => {
    assert.deepEqual(defaultClause(stage), { column: "stage", op: "in", value: [] });
    assert.deepEqual(defaultClause(title), { column: "title", op: "contains", value: "" });
    assert.deepEqual(defaultClause(amount), { column: "amount", op: "eq", value: null });
    assert.deepEqual(defaultClause(tags), { column: "tags", op: "has_any", value: [] });
    assert.deepEqual(defaultClause(paid), { column: "paid", op: "is_true" });
    assert.deepEqual(defaultClause(col("f", "file", "F", 0)), { column: "f", op: "is_empty" });
    for (const c of [stage, title, amount, tags, paid, due]) assert.equal(defaultClause(c).op, FILTER_OPS[c.type][0]);
  });

  test("groupStarters begin incomplete, never two identical complete members", () => {
    for (const c of [stage, title, amount, tags, due]) for (const m of groupStarters(c)) assert.equal(isCompleteValue(c, m.op, "value" in m ? m.value : undefined), false);
    const [x, y] = groupStarters(paid);
    assert.notDeepEqual(x, y);
  });

  test("setColumnClause replaces the first clause on the column, keeps others (stacked AND)", () =>
    assert.deepEqual(setColumnClause([a1, b1, a2], "a", a3), [a3, b1, a2]));

  test("setColumnClause appends when the column has no clause and removes the first on null", () => {
    assert.deepEqual(setColumnClause([b1], "a", a1), [b1, a1]);
    assert.deepEqual(setColumnClause([a1, b1, a2], "a", null), [b1, a2]);
    assert.deepEqual(setColumnClause([b1], "a", null), [b1]);
  });

  test("setColumnClause does not mutate its input", () => {
    const f = [a1, b1];
    setColumnClause(f, "a", a3);
    assert.deepEqual(f, [a1, b1]);
  });

  test("replaceClauseAt replaces or removes by index; out of range is a no-op copy", () => {
    const f = [a1, b1, a2];
    assert.deepEqual(replaceClauseAt(f, 1, a3), [a1, a3, a2]);
    assert.deepEqual(replaceClauseAt(f, 0, null), [b1, a2]);
    assert.deepEqual(replaceClauseAt(f, 5, a3), f);
    assert.notEqual(replaceClauseAt(f, 5, a3), f);
    assert.deepEqual(f, [a1, b1, a2]);
  });

  test("removeClause drops the clause at an index without mutating; out of range is a no-op copy", () => {
    const f = [a1, b1, a2];
    assert.deepEqual(removeClause(f, 1), [a1, a2]);
    assert.deepEqual(removeClause(f, -1), f);
    assert.notEqual(removeClause(f, 3), f);
    assert.deepEqual(f, [a1, b1, a2]);
  });

  test("a relative value naming an Object.prototype key is not treated as relative", () =>
    assert.equal(clauseLabel(due, { column: "due", op: "eq", value: { relative: "toString" } }, () => "x"), "Due is on x"));

  test("a datetime column has no is/is-not-on: eq is a whole-day range, neq is not offered", () => {
    assert.deepEqual(filterOpsFor(at).includes("eq"), true);
    assert.deepEqual(filterOpsFor(at).includes("neq"), false);
    assert.deepEqual(filterOpsFor(due).includes("neq"), true); // a plain date is a day already
    for (const t of ["datetime", "created_at", "updated_at"] as const) assert.equal(filterOpsFor(col("k", t, "K", 0)).includes("neq"), false);
    // a clause already holding neq stays selectable so it can be seen and changed
    assert.equal(filterOpsFor(at, "neq").includes("neq"), true);
  });

  test("normalizeClause turns a datetime eq on a day into the whole local day, inclusive", () => {
    const lo = new Date(2026, 8, 27, 0, 0, 0, 0).toISOString();
    const hi = new Date(2026, 8, 27, 23, 59, 59, 999).toISOString();
    assert.deepEqual(normalizeClause(at, { column: "at", op: "eq", value: "2026-09-27" }), { column: "at", op: "between", value: [lo, hi] });
    // dates, relative values and other ops are left alone
    const d: FilterClause = { column: "due", op: "eq", value: "2026-09-27" };
    assert.equal(normalizeClause(due, d), d);
    const r: FilterClause = { column: "at", op: "eq", value: { relative: "today" } };
    assert.equal(normalizeClause(at, r), r);
    const g: FilterClause = { column: "at", op: "gt", value: "2026-09-27T10:00:00.000Z" };
    assert.equal(normalizeClause(at, g), g);
  });

  test("dayOfRange recognises a whole-day range so it reopens as \"is on\"", () => {
    const lo = new Date(2026, 8, 27, 0, 0, 0, 0).toISOString();
    const hi = new Date(2026, 8, 27, 23, 59, 59, 999).toISOString();
    assert.equal(dayOfRange(lo, hi), "2026-09-27");
    assert.equal(dayOfRange(lo, new Date(2026, 8, 27, 12).toISOString()), null);
    assert.equal(dayOfRange("nope", hi), null);
  });

  test("a between whose bounds are reversed is not complete; equal bounds are", () => {
    assert.equal(isCompleteValue(amount, "between", [20, 10]), false);
    assert.equal(isCompleteValue(amount, "between", [10, 20]), true);
    assert.equal(isCompleteValue(amount, "between", [10, 10]), true);
    assert.equal(isCompleteValue(due, "between", ["2026-09-10", "2026-09-01"]), false);
    assert.equal(isCompleteValue(due, "between", ["2026-09-01", "2026-09-10"]), true);
    assert.equal(isCompleteValue(amount, "between", [10, null]), false);
    assert.equal(isCompleteValue(tags, "is_empty", undefined), true);
    assert.equal(isCompleteValue(tags, "has_any", []), false);
  });

  test("facet row keys differ for null, \"null\", 1 and \"1\"", () => {
    const keys = [null, "null", 1, "1", true, "true", ""].map(facetRowKey);
    assert.equal(new Set(keys).size, keys.length);
  });

  test("a whole-day datetime range reads as \"is on <day>\" in its label and reopens as eq", () => {
    const lo = new Date(2026, 8, 27, 0, 0, 0, 0).toISOString();
    const hi = new Date(2026, 8, 27, 23, 59, 59, 999).toISOString();
    const range: FilterClause = { column: "at", op: "between", value: [lo, hi] };
    assert.equal(clauseLabel(at, range, String), "At is on 2026-09-27");
    assert.deepEqual(denormalizeClause(at, range), { column: "at", op: "eq", value: "2026-09-27" });
    // any other range, and non-datetime columns, are unchanged
    const other: FilterClause = { column: "at", op: "between", value: [lo, lo] };
    assert.equal(denormalizeClause(at, other), other);
    assert.equal(denormalizeClause(undefined, range), range);
    assert.equal(denormalizeClause(amount, { column: "amount", op: "between", value: [1, 2] }).op, "between");
  });

  test("valueForOp keeps what fits the new operator and drops what does not", () => {
    assert.equal(valueForOp("is_empty", ["a"], "in", tags), undefined);
    assert.deepEqual(valueForOp("in", ["a"], "not_in", stage), ["a"]);
    assert.deepEqual(valueForOp("in", "x", "contains", stage), []);
    assert.deepEqual(valueForOp("between", 5, "eq", amount), [null, null]);
    assert.equal(valueForOp("gt", [1, 2], "between", amount), null);
    assert.deepEqual(valueForOp("between", { relative: "today" }, "eq", due), { relative: "today" });
    assert.deepEqual(valueForOp("gt", { relative: "today" }, "eq", due), { relative: "today" });
    assert.deepEqual(valueForOp("neq", { relative: "today" }, "lt", due), { relative: "today" });
    assert.equal(isCompleteValue(due, "lt", { relative: "today" }), true);
    // a datetime "is on" holds a day, the other ops an instant
    assert.equal(valueForOp("gt", "2026-09-27", "eq", at), null);
    assert.equal(valueForOp("eq", "2026-09-27T10:00:00.000Z", "gt", at), null);
  });
});

describe("[ops-ui] OR-group list edits", () => {
  const a: FilterClause = { column: "stage", op: "in", value: ["a"] };
  const b: FilterClause = { column: "notes", op: "is_empty" };
  const c: FilterClause = { column: "amount", op: "gt", value: 1 };
  const g = { any: [a, b] };

  test("setGroupAt replaces a group, appends at the end and keeps the other items", () => {
    const g2 = { any: [a, c] };
    assert.deepEqual(setGroupAt([c, g], 1, g2), [c, g2]);
    assert.deepEqual(setGroupAt([c], 1, g), [c, g]);
    assert.deepEqual(setGroupAt([c], 7, g), [c]); // out of range: unchanged copy
  });

  test("setGroupAt with fewer than 2 members is not a group", () => {
    assert.deepEqual(setGroupAt([c, g], 1, { any: [a] }), [c, a]);
    assert.deepEqual(setGroupAt([c, g], 1, { any: [] }), [c]);
    assert.deepEqual(setGroupAt([c, g], 1, null), [c]);
  });

  test("removeGroupAt removes only a group", () => {
    assert.deepEqual(removeGroupAt([c, g], 1), [c]);
    assert.deepEqual(removeGroupAt([c, g], 0), [c, g]);
    assert.deepEqual(removeGroupAt([c, g], 5), [c, g]);
  });

  test("clause helpers skip groups: a column's clause and an index edit never touch a member", () => {
    assert.deepEqual(setColumnClause([g, c], "stage", { column: "stage", op: "in", value: ["b"] }), [g, c, { column: "stage", op: "in", value: ["b"] }]);
    assert.deepEqual(setColumnClause([g, c], "amount", null), [g]);
    assert.deepEqual(replaceClauseAt([g, c], 0, c), [g, c]); // a group is edited with setGroupAt
    assert.deepEqual(removeClause([g, c], 0), [g, c]);
    assert.deepEqual(removeClause([g, c], 1), [g]);
  });
});
