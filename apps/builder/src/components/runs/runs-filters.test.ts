import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { RunsQuerySchema } from "@wb/types";
import { RUN_STATUSES, runFiltersFromParams, runFiltersToSearch, runsQuery, setRunFilter } from "./runs-filters.ts";

const WF = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const TB = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";

describe("[builder-ui] runs filters", () => {
  test("the URL's workflow, table and status become the filters", () => {
    assert.deepEqual(runFiltersFromParams({ workflow: WF, table: TB, status: "failed" }), { workflow: WF, table: TB, status: "failed" });
  });

  test("an unknown status or a workflow that is not an id is dropped, never sent to the server", () => {
    assert.deepEqual(runFiltersFromParams({ status: "exploded", workflow: "not-a-uuid", table: "1 or 1=1" }), {});
  });

  test("repeated or empty parameters: the first non-empty value wins", () => {
    assert.deepEqual(runFiltersFromParams({ status: ["running", "failed"], workflow: "" }), { status: "running" });
    assert.deepEqual(runFiltersFromParams({}), {});
  });

  test("filters to a canonical query string (workflow, table, status) and back", () => {
    const f = { status: "completed", workflow: WF } as const;
    const search = runFiltersToSearch(f);
    assert.equal(search, `?workflow=${WF}&status=completed`);
    assert.deepEqual(runFiltersFromParams(Object.fromEntries(new URLSearchParams(search))), f);
    assert.equal(runFiltersToSearch({}), "");
  });

  test("setting a filter replaces it; undefined clears it; other filters stay", () => {
    assert.deepEqual(setRunFilter({ status: "running", workflow: WF }, "status", "failed"), { status: "failed", workflow: WF });
    assert.deepEqual(setRunFilter({ status: "running", workflow: WF }, "status", undefined), { workflow: WF });
    assert.deepEqual(setRunFilter({}, "workflow", "junk"), {});
  });

  test("the query has a page size and never a cursor (the cursor is the page param, not the cache key)", () => {
    assert.deepEqual(runsQuery({ status: "running" }), { status: "running", limit: 50 });
    assert.ok(!("before" in runsQuery({})));
  });

  test("built queries are valid for the frozen RunsQuerySchema", () => {
    assert.equal(RunsQuerySchema.safeParse(runsQuery({})).success, true);
    assert.equal(RunsQuerySchema.safeParse(runsQuery({ workflow: WF, table: TB, status: "failed" })).success, true);
    assert.equal(RunsQuerySchema.safeParse({ ...runsQuery({}), before: "CUR" }).success, true);
  });

  test("statuses are the frozen RunStatus values", () => {
    assert.deepEqual([...RUN_STATUSES], ["running", "completed", "failed", "cancelled"]);
  });
});
