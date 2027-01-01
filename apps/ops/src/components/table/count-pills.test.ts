import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { FilterItem } from "@wb/types";
import { activePill, nextSeen, noSeenPills, pillClause, pillItems, pillsColumn, togglePill, withoutColumn } from "./count-pills.ts";

const col = (id: string, key: string, type: string, extra: Record<string, unknown> = {}) => ({ id, key, type, deletedAt: null, ...extra }) as never;
const other: FilterItem = { column: "owner", op: "eq", value: "x" };

describe("[ops-ui] count pills (CE-O5)", () => {
  test("pillsColumn: the configured column when it is a live status or select column the caller can see, else null", () => {
    const columns = [col("c1", "state", "status"), col("c2", "kind", "select"), col("c3", "name", "text"), col("c4", "old", "select", { deletedAt: "2026-01-01" })];
    const access = { columns: { state: "read", kind: "hidden", name: "edit", old: "edit" } } as never;
    assert.equal(pillsColumn({ column: "state" }, columns, access)?.id, "c1");
    assert.equal(pillsColumn({ column: "kind" }, columns, access), null); // hidden
    assert.equal(pillsColumn({ column: "name" }, columns, access), null); // not a status or select
    assert.equal(pillsColumn({ column: "old" }, columns, access), null); // deleted
    assert.equal(pillsColumn({ column: "nope" }, columns, access), null);
    assert.equal(pillsColumn(undefined, columns, access), null);
  });
  test("pillClause: a value is an 'in' clause, the empty bucket is is_empty", () => {
    assert.deepEqual(pillClause("state", "open"), { column: "state", op: "in", value: ["open"] });
    assert.deepEqual(pillClause("state", null), { column: "state", op: "is_empty" });
  });
  test("withoutColumn drops the column's own clauses (so every pill counts what choosing it would list) and keeps the rest", () => {
    const own = pillClause("state", "open");
    assert.deepEqual(withoutColumn([other, own], "state"), [other]);
    const group: FilterItem = { any: [{ column: "state", op: "eq", value: "x" }, { column: "kind", op: "eq", value: "y" }] } as never;
    assert.deepEqual(withoutColumn([group], "state"), [group]); // an OR-group is the user's own filter: left alone
  });
  test("activePill: exactly the one clause a pill sets; anything else is no pill", () => {
    assert.deepEqual(activePill([other, pillClause("state", "open")], "state"), { value: "open" });
    assert.deepEqual(activePill([pillClause("state", null)], "state"), { value: null });
    assert.equal(activePill([other], "state"), undefined);
    assert.equal(activePill([{ column: "state", op: "in", value: ["a", "b"] }], "state"), undefined);
    assert.equal(activePill([pillClause("state", "a"), pillClause("state", "b")], "state"), undefined);
  });
  test("togglePill: click selects; click again clears; another pill replaces; the user's other filters stay", () => {
    const sel = togglePill([other], "state", "open");
    assert.deepEqual(sel, [other, pillClause("state", "open")]);
    assert.deepEqual(togglePill(sel, "state", "open"), [other]);
    assert.deepEqual(togglePill(sel, "state", "done"), [other, pillClause("state", "done")]);
    assert.deepEqual(togglePill([{ column: "state", op: "in", value: ["a", "b"] }, other], "state", "open"), [other, pillClause("state", "open")]);
  });
  test("pillItems: one pill per value with its count and label, the empty bucket labelled, and the total for 'All'", () => {
    const out = pillItems({ values: [{ value: "open", label: "Open", count: 5 }, { value: "done", label: "Done", count: 2 }, { value: null, label: "(Empty)", count: 1 }], partial: false });
    assert.deepEqual(out.pills.map((p) => [p.value, p.label, p.count]), [["open", "Open", 5], ["done", "Done", 2], [null, "No value", 1]]);
    assert.equal(out.total, 8);
    assert.equal(out.partial, false);
  });
  test("pillItems: zero-count values are kept (a status with no rows is still a choice), counts are never negative, partial passes through", () => {
    const out = pillItems({ values: [{ value: "x", label: "X", count: 0 }], partial: true });
    assert.deepEqual(out.pills.map((p) => p.count), [0]);
    assert.equal(out.partial, true);
  });
  const pill = (value: string | null, count: number) => ({ value, label: String(value), count });
  const answer = (pills: ReturnType<typeof pill>[], partial = false) => ({ pills, total: pills.reduce((n, p) => n + p.count, 0), partial });
  const view = (s: ReturnType<typeof nextSeen>) => s.pills.map((p) => [p.value, p.count]);
  test("nextSeen: a value the answer leaves out stays in its place with a zero count", () => {
    const first = nextSeen(noSeenPills("t/c"), "t/c", answer([pill("open", 5), pill("done", 2), pill(null, 1)]));
    assert.deepEqual(view(nextSeen(first, "t/c", answer([pill("done", 1)]))), [["open", 0], ["done", 1], [null, 0]]);
  });
  test("nextSeen: new values go in the server's order, each after the value before it in the answer", () => {
    const first = nextSeen(noSeenPills("t/c"), "t/c", answer([pill("done", 2)]));
    assert.deepEqual(view(nextSeen(first, "t/c", answer([pill("open", 1), pill("done", 2), pill("late", 4)]))), [["open", 1], ["done", 2], ["late", 4]]);
    const two = nextSeen(noSeenPills("t/c"), "t/c", answer([pill("a", 1), pill("c", 1)]));
    assert.deepEqual(view(nextSeen(two, "t/c", answer([pill("a", 1), pill("b", 1), pill("c", 1)]))).map((x) => x[0]), ["a", "b", "c"]);
  });
  test("nextSeen: a partial (timed-out) answer keeps the last counts instead of zeroing every pill", () => {
    const first = nextSeen(noSeenPills("t/c"), "t/c", answer([pill("open", 5), pill("done", 2)]));
    assert.deepEqual(view(nextSeen(first, "t/c", { pills: [], total: 0, partial: true })), [["open", 5], ["done", 2]]);
  });
  test("nextSeen: every count keeps the digits of the widest one shown, and another table or column starts over", () => {
    const big = nextSeen(noSeenPills("t/c"), "t/c", answer([pill("open", 123456)]));
    assert.equal(big.digits, 6);
    const small = nextSeen(big, "t/c", answer([pill("open", 2)]));
    assert.equal(small.digits, 6);
    const other = nextSeen(small, "t/d", answer([pill("open", 2)]));
    assert.equal(other.digits, 1);
    assert.deepEqual(view(nextSeen(small, "t/d", answer([pill("x", 1)]))), [["x", 1]]);
  });
  test("nextSeen: returns the same object when nothing changed (the strip's state must settle)", () => {
    const first = nextSeen(noSeenPills("t/c"), "t/c", answer([pill("open", 5)]));
    assert.equal(nextSeen(first, "t/c", answer([pill("open", 5)])), first);
  });
  test("the strip renders the kept pills and gives every count the shared width", () => {
    const src = readFileSync(new URL("./count-pills-strip.tsx", import.meta.url), "utf8");
    assert.match(src, /view\.pills\.map\(/);
    assert.doesNotMatch(src, /items\.pills\.map\(/);
    assert.equal((src.match(/style=\{countStyle\}/g) ?? []).length, 2); // the All pill and each value pill
    assert.match(src, /minWidth: `\$\{view\.digits\}ch`/);
  });
});
