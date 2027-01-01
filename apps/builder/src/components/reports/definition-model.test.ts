import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  addDimension, addJoin, definitionProblems, bucketAllowed, canToggleScope, emptyDefinition, joinPath, linkOptions, measureFns, percentOperands,
  problemsAt, removeDimension, removeJoin, setBucket, setScope, uniqueKey, refOptions, type TableMeta,
} from "./definition-model.ts";

const col = (key: string, type: string, linkTableId: string | null = null) => ({ key, label: key, type, linkTableId });
const METAS: TableMeta[] = [
  { id: "t_v", key: "vehicles", name: "Vehicles", columns: [col("registration", "text"), col("hub", "link", "t_h"), col("odometer", "number"), col("sold_on", "date"), col("created_at", "created_at"), col("lifecycle", "status")] },
  { id: "t_h", key: "hubs", name: "Hub", columns: [col("name", "text"), col("city", "link", "t_c"), col("opened", "datetime")] },
  { id: "t_c", key: "cities", name: "City", columns: [col("name", "text"), col("region", "link", "t_r")] },
  { id: "t_r", key: "regions", name: "Region", columns: [col("name", "text"), col("parent", "link", "t_v")] },
];
const base = () => emptyDefinition("vehicles");

describe("[builder-ui] report designer: joins", () => {
  test("a new report is a table source with no joins and no dimensions", () => {
    assert.deepEqual(base(), { version: 1, source: { kind: "table", table: "vehicles" }, joins: [], filters: [], dimensions: [], measures: [{ key: "rows", label: "Rows", fn: "count" }] });
  });

  test("Add linked table offers the source's link columns first", () => {
    const opts = linkOptions(base(), METAS);
    assert.deepEqual(opts.map((o) => [o.from, o.link, o.path]), [["source", "hub", "Vehicles → Hub"]]);
  });

  test("the path reads Vehicles → Hub → City", () => {
    let d = addJoin(base(), METAS, "source", "hub");
    d = addJoin(d, METAS, "hub", "city");
    assert.deepEqual(d.joins, [{ as: "hub", from: "source", link: "hub" }, { as: "city", from: "hub", link: "city" }]);
    assert.equal(joinPath(d, METAS, "city"), "Vehicles → Hub → City");
  });

  test("hops stop at 3: no link is offered from a third-level join", () => {
    let d = addJoin(base(), METAS, "source", "hub");
    d = addJoin(d, METAS, "hub", "city");
    d = addJoin(d, METAS, "city", "region");
    assert.equal(joinPath(d, METAS, "region"), "Vehicles → Hub → City → Region");
    // region.parent links back to vehicles (cycles are allowed) but would be hop 4
    assert.deepEqual(linkOptions(d, METAS).filter((o) => o.from === "region"), []);
    assert.throws(() => addJoin(d, METAS, "region", "parent"), /hops/);
  });

  test("at most 5 joins in total", () => {
    let d = base();
    d = { ...d, joins: Array.from({ length: 5 }, (_, i) => ({ as: `j${i}`, from: "source", link: "hub" })) };
    assert.deepEqual(linkOptions(d, METAS), []);
    assert.throws(() => addJoin(d, METAS, "source", "hub"), /5 joins/);
  });

  test("the same link twice gets a fresh alias; aliases are never `source` or `state`", () => {
    let d = addJoin(base(), METAS, "source", "hub");
    d = addJoin(d, METAS, "source", "hub");
    assert.deepEqual(d.joins.map((j) => j.as), ["hub", "hub_2"]);
  });

  test("removing a join drops the joins below it and what uses them", () => {
    let d = addJoin(base(), METAS, "source", "hub");
    d = addJoin(d, METAS, "hub", "city");
    d = addDimension(d, METAS, "city.name", "City");
    d = addDimension(d, METAS, "registration", "Registration");
    const out = removeJoin(d, "hub");
    assert.deepEqual(out.joins, []);
    assert.deepEqual(out.dimensions.map((x) => x.ref), ["registration"]);
  });
});

describe("[builder-ui] report designer: join removal and measures", () => {
  test("removing a join drops measures on it, ratio percents that lost an operand and empty share percents", () => {
    let d = addJoin(base(), METAS, "source", "hub");
    d = {
      ...d,
      measures: [
        { key: "n", label: "N", fn: "count" as const },
        { key: "c", label: "C", fn: "count" as const, ref: "hub.name" },
        { key: "ratio", label: "R", fn: "percent" as const, numerator: "c", denominator: "n" },
        { key: "share", label: "S", fn: "percent" as const, where: [{ column: "hub.name", op: "eq" as const, value: "x" }] },
      ],
    };
    assert.deepEqual(removeJoin(d, "hub").measures.map((m) => m.key), ["n"]);
  });
});

describe("[builder-ui] report designer: columns, buckets, scope", () => {
  test("refs run over the source, each join and state.* for time in state", () => {
    const d = addJoin(base(), METAS, "source", "hub");
    const refs = refOptions(d, METAS).map((r) => r.ref);
    assert.ok(refs.includes("registration") && refs.includes("hub.name") && refs.includes("hub.city"));
    assert.ok(!refs.some((r) => r.startsWith("state.")));
    const st = { ...d, source: { kind: "state_time" as const, table: "vehicles", statusColumn: "lifecycle", windowDays: 35 } };
    const sr = refOptions(st, METAS).map((r) => r.ref);
    assert.deepEqual(sr.filter((r) => r.startsWith("state.")), ["state.key", "state.day", "state.seconds"]);
  });

  test("a bucket only on date and datetime columns", () => {
    for (const t of ["date", "datetime", "created_at", "updated_at"]) assert.equal(bucketAllowed(t), true, t);
    for (const t of ["text", "number", "link", "status", "checkbox"]) assert.equal(bucketAllowed(t), false, t);
    const d = addJoin(base(), METAS, "source", "hub");
    const opts = refOptions(d, METAS);
    assert.equal(opts.find((o) => o.ref === "sold_on")?.bucketable, true);
    assert.equal(opts.find((o) => o.ref === "hub.opened")?.bucketable, true);
    assert.equal(opts.find((o) => o.ref === "registration")?.bucketable, false);
    assert.equal(opts.find((o) => o.ref === "state.day"), undefined);
  });

  test("state.day is bucketable-free: it is already a day", () => {
    const st = { ...base(), source: { kind: "state_time" as const, table: "vehicles", statusColumn: "lifecycle", windowDays: 35 } };
    assert.equal(refOptions(st, METAS).find((o) => o.ref === "state.day")?.bucketable, false);
  });

  test("the shield toggle is disabled with a bucket, and a bucket clears a set shield", () => {
    let d = addDimension(base(), METAS, "sold_on", "Sold on");
    assert.equal(canToggleScope(d.dimensions[0]), true);
    d = { ...d, dimensions: [setScope(d.dimensions[0], true)] };
    assert.equal(d.dimensions[0].scope, true);
    const b = setBucket(d.dimensions[0], "month");
    assert.equal(b.bucket, "month");
    assert.equal(b.scope, undefined);
    assert.equal(canToggleScope(b), false);
    assert.equal(setScope(b, true).scope, undefined);
    assert.equal(setBucket(b, undefined).bucket, undefined);
  });

  test("dimension keys are unique, valid and without __", () => {
    let d = addDimension(base(), METAS, "registration", "Registration");
    d = addDimension(d, METAS, "registration", "Registration");
    assert.deepEqual(d.dimensions.map((x) => x.key), ["registration", "registration_2"]);
    assert.equal(uniqueKey("Hub / City — 2026", []), "hub_city_2026");
    assert.ok(!uniqueKey("a__b", []).includes("__"));
    assert.ok(["source", "state"].every((k) => uniqueKey(k, []) !== k));
    assert.ok(uniqueKey("x".repeat(80), []).length <= 40);
  });

  test("at most 8 dimensions", () => {
    let d = base();
    for (let i = 0; i < 8; i++) d = addDimension(d, METAS, "registration", `R${i}`);
    assert.throws(() => addDimension(d, METAS, "registration", "one more"), /8 dimensions/);
  });
});

describe("[builder-ui] report designer: measures", () => {
  test("functions allowed per column type", () => {
    assert.deepEqual(measureFns("number"), ["count", "sum", "avg", "min", "max", "distinct"]);
    assert.deepEqual(measureFns("text"), ["count", "distinct"]);
    assert.deepEqual(measureFns("date"), ["count", "min", "max", "distinct"]);
    assert.deepEqual(measureFns(null), ["count"]);
    assert.deepEqual(measureFns("seconds"), ["count", "sum", "avg"]);
  });

  test("percent picks two earlier count or sum measures", () => {
    const d = {
      ...base(),
      measures: [
        { key: "on", label: "On", fn: "sum" as const, ref: "odometer" },
        { key: "avg_odo", label: "Avg", fn: "avg" as const, ref: "odometer" },
        { key: "n", label: "N", fn: "count" as const },
        { key: "pct", label: "Pct", fn: "percent" as const, numerator: "on", denominator: "n" },
        { key: "later", label: "Later", fn: "count" as const },
      ],
    };
    assert.deepEqual(percentOperands(d, 3), ["on", "n"]);
    assert.deepEqual(percentOperands(d, 4), ["on", "n"]);
    assert.deepEqual(percentOperands(d, 0), []);
    assert.deepEqual(percentOperands(d, 2), ["on"]);
  });
});

describe("[builder-ui] report designer: server problems", () => {
  const problems = [
    { path: "dimensions[1].bucket", code: "invalid_bucket", message: "Only date columns can be bucketed" },
    { path: "measures[0].ref", code: "unknown_column", message: "No column x" },
    { path: "measures[0].ref", code: "type", message: "sum needs a number" },
    { path: "joins[0]", code: "hops", message: "too deep" },
  ];
  test("problems show inline by path", () => {
    assert.deepEqual(problemsAt(problems, "dimensions[1]"), ["Only date columns can be bucketed"]);
    assert.deepEqual(problemsAt(problems, "measures[0]"), ["No column x", "sum needs a number"]);
    assert.deepEqual(problemsAt(problems, "measures[0].ref"), ["No column x", "sum needs a number"]);
    assert.deepEqual(problemsAt(problems, "measures[1]"), []);
    assert.deepEqual(problemsAt(problems, "dimensions[10]"), []);
    assert.deepEqual(problemsAt(problems, "joins"), ["too deep"]);
  });
  test("the server writes an index with a dot: filters.0.value, dimensions.1.ref", () => {
    const dotted = [
      { path: "filters.0.value", code: "invalid_filter", message: "not a date" },
      { path: "dimensions.1.ref", code: "unknown_column", message: "No column y" },
      { path: "dimensions.10.ref", code: "unknown_column", message: "No column z" },
      { path: "measures.0.where.0.op", code: "invalid_filter", message: "no such operator" },
    ];
    assert.deepEqual(problemsAt(dotted, "filters"), ["not a date"]);
    assert.deepEqual(problemsAt(dotted, "dimensions[1]"), ["No column y"]);
    assert.deepEqual(problemsAt(dotted, "measures[0]"), ["no such operator"]);
  });
});

describe("[builder-ui] definition problems before save", () => {
  test("a new report is valid; no measures, a blank label and a missing status column are each refused inline", () => {
    assert.deepEqual(definitionProblems(base()), []);
    assert.deepEqual(definitionProblems({ ...base(), measures: [] }).map((p) => p.path), ["measures"]);
    const blank = { ...base(), dimensions: [{ key: "hub", label: " ", ref: "hub" }] };
    assert.deepEqual(definitionProblems(blank).map((p) => p.path), ["dimensions[0].label"]);
    const noStatus = { ...base(), source: { kind: "state_time" as const, table: "vehicles", statusColumn: "", windowDays: 35 } };
    assert.ok(definitionProblems(noStatus).some((p) => p.path === "source.statusColumn"));
  });
});

describe("[builder-ui] report designer: display follows the dimensions", () => {
  const withDisplay = () => {
    let d = addDimension(base(), METAS, "registration", "Registration");
    d = addDimension(d, METAS, "odometer", "Odometer");
    return { ...d, display: { chart: "line" as const, x: "registration", series: "odometer", y: ["rows"], groupBy: ["registration", "odometer"] } };
  };
  test("removing a dimension drops it from display.groupBy / x / series, so the definition still saves", () => {
    const d = removeDimension(withDisplay(), 1);
    assert.deepEqual(d.display, { chart: "line", x: "registration", y: ["rows"], groupBy: ["registration"] });
    assert.deepEqual(definitionProblems(d), []);
    assert.deepEqual(removeDimension(withDisplay(), 0).display?.groupBy, ["odometer"]);
  });
  test("removing a join drops the dimensions it fed from display too", () => {
    let d = addJoin(base(), METAS, "source", "hub");
    d = addDimension(d, METAS, "hub.name", "Hub name");
    d = addDimension(d, METAS, "registration", "Registration");
    d = { ...d, display: { groupBy: ["hub_name", "registration"] } };
    const out = removeJoin(d, "hub");
    assert.deepEqual(out.display?.groupBy, ["registration"]);
    assert.deepEqual(definitionProblems(out), []);
  });
});
