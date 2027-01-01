import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tk } from "../table-grid/keys.ts";
import {
  parseRunFilters,
  parseTaskFilters,
  runChangedKeys,
  runHref,
  toRunSearchParams,
  toTaskSearchParams,
} from "./tasks-runs.ts";

const sp = (s: string) => new URLSearchParams(s);

describe("[ops-ui] my tasks filters in the URL", () => {
  test("parse reads module, table and workflow, ignoring blanks and unknown keys", () => {
    assert.deepEqual(parseTaskFilters(sp("module=m1&table=t1&workflow=w1&x=1")), { module: "m1", table: "t1", workflow: "w1" });
    assert.deepEqual(parseTaskFilters(sp("module=&table=t1")), { table: "t1" });
    assert.deepEqual(parseTaskFilters(sp("")), {});
  });

  test("toTaskSearchParams keeps unrelated params, drops cleared filters", () => {
    assert.equal(toTaskSearchParams({ table: "t1" }, sp("module=m1&other=1")).toString(), "other=1&table=t1");
    assert.equal(toTaskSearchParams({}, sp("module=m1")).toString(), "");
  });

  test("round trip", () => {
    const f = { module: "m", table: "t", workflow: "w" };
    assert.deepEqual(parseTaskFilters(toTaskSearchParams(f, sp(""))), f);
  });
});

describe("[ops-ui] recent runs filters in the URL", () => {
  test("status is validated against the run statuses", () => {
    assert.deepEqual(parseRunFilters(sp("status=running&workflow=w")), { status: "running", workflow: "w" });
    assert.deepEqual(parseRunFilters(sp("status=bogus")), {});
  });

  test("round trip", () => {
    const f = { status: "failed" as const, table: "t", workflow: "w" };
    assert.deepEqual(parseRunFilters(toRunSearchParams(f, sp(""))), f);
    assert.equal(toRunSearchParams({}, sp("status=failed")).toString(), "");
  });
});

describe("[ops-ui] run links", () => {
  test("a bound run opens its record, a standalone run opens the run view", () => {
    assert.equal(runHref("acme", { id: "r1", tableId: "t1", rowId: "row1" }), "/acme/t/t1/r/row1");
    assert.equal(runHref("acme", { id: "r2", tableId: null, rowId: null }), "/acme/runs/r2");
  });
});

describe("[ops-ui] run_changed invalidation", () => {
  test("covers My tasks, Recent runs and the run itself", () => {
    assert.deepEqual(runChangedKeys("ws1", { run_id: "r1", lsn: null }), [tk.myTasks("ws1"), tk.recentRuns("ws1"), tk.slaRuns("ws1"), tk.run("r1")]);
  });
  test("a payload without run_id still refreshes the lists", () => {
    assert.deepEqual(runChangedKeys("ws1", undefined), [tk.myTasks("ws1"), tk.recentRuns("ws1"), tk.slaRuns("ws1")]);
  });
});
