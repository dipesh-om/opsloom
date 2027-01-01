import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decodeFilters, encodeFilters, encodeSorts } from "@wb/types";
import type { FilterClause, FilterItem, SortSpec } from "@wb/types";
import { parseReportSearchParams, pruneViewState, toReportSearchParams } from "./url.ts";

const filters: FilterItem[] = [{ column: "hub", op: "in", value: ["blr"] }, { any: [{ column: "city", op: "eq", value: "x" }, { column: "city", op: "eq", value: "y" }] }];
const sorts: SortSpec[] = [{ column: "hours", dir: "desc" }, { column: "hub", dir: "asc" }];

describe("[reports] url keys f, s, g", () => {
  test("no key present parses to null", () => {
    assert.equal(parseReportSearchParams(new URLSearchParams("q=1&v=2")), null);
  });
  test("f and s decode through the table codec; g is a comma list", () => {
    const sp = new URLSearchParams({ f: encodeFilters(filters), s: encodeSorts(sorts), g: "hub,city" });
    const parsed = parseReportSearchParams(sp)!;
    assert.deepEqual(parsed.state.filters, filters);
    assert.deepEqual(parsed.state.sorts, sorts);
    assert.deepEqual(parsed.state.groupBy, ["hub", "city"]);
    assert.deepEqual(parsed.warnings, []);
  });
  test("g present but empty means no grouping (distinct from absent)", () => {
    assert.deepEqual(parseReportSearchParams(new URLSearchParams("g="))!.state.groupBy, []);
    assert.equal(parseReportSearchParams(new URLSearchParams("f=" + encodeURIComponent(encodeFilters(filters))))!.state.groupBy, null);
  });
  test("malformed f or s is dropped with a warning, never thrown", () => {
    const parsed = parseReportSearchParams(new URLSearchParams("f=%7Bnope&s=!!"))!;
    assert.deepEqual(parsed.state.filters, []);
    assert.deepEqual(parsed.state.sorts, []);
    assert.deepEqual(parsed.warnings, ["bad_filters", "bad_sort"]);
  });
  test("g drops invalid keys and duplicates", () => {
    assert.deepEqual(parseReportSearchParams(new URLSearchParams("g=hub,,Bad Key,hub,city"))!.state.groupBy, ["hub", "city"]);
  });
  test("serialise omits empty parts and round-trips", () => {
    assert.equal(toReportSearchParams({ filters: [], sorts: [], groupBy: null }).toString(), "");
    const sp = toReportSearchParams({ filters, sorts, groupBy: ["hub"] });
    assert.deepEqual(decodeFilters(sp.get("f")!), filters);
    assert.equal(sp.get("g"), "hub");
    assert.deepEqual(parseReportSearchParams(sp)!.state, { filters, sorts, groupBy: ["hub"] });
  });
  test("an explicitly empty group-by is written as g=", () => {
    assert.equal(toReportSearchParams({ filters: [], sorts: [], groupBy: [] }).toString(), "g=");
  });
});

describe("[reports] pruneViewState", () => {
  const f = (column: string): FilterClause => ({ column, op: "eq", value: 1 });
  const all = new Set(["team", "hours", "agent"]);
  const sortKeys = new Set(["team", "hours"]);
  test("sorts follow the sort keys, filters follow the filter keys (filters apply before group by)", () => {
    const out = pruneViewState({ filters: [f("team"), f("agent"), f("gone")], sorts: [{ column: "agent", dir: "asc" }, { column: "hours", dir: "desc" }], groupBy: ["team"] }, { sortKeys, filterKeys: all });
    assert.deepEqual(out.filters, [f("team"), f("agent")]);
    assert.deepEqual(out.sorts, [{ column: "hours", dir: "desc" }]);
    assert.deepEqual(out.groupBy, ["team"]);
  });
  test("groups shrink; a group with one clause left becomes that clause; an empty one goes", () => {
    const out = pruneViewState({ filters: [{ any: [f("team"), f("gone")] }, { any: [f("gone"), f("x")] }, { any: [f("team"), f("hours"), f("gone")] }], sorts: [], groupBy: null }, { sortKeys, filterKeys: all });
    assert.deepEqual(out.filters, [f("team"), { any: [f("team"), f("hours")] }]);
  });
  test("returns the same object when nothing changes", () => {
    const s = { filters: [f("team")], sorts: [], groupBy: null };
    assert.equal(pruneViewState(s, { sortKeys, filterKeys: all }), s);
  });
});
