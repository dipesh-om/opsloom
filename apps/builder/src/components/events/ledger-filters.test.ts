import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CancelRunRequestSchema, LedgerQuerySchema } from "@wb/types";
import { JOB_STATUSES, applyLedgerChange, eventFilters, jobFilters, ledgerSearch, ledgerStateFromParams, parseTab } from "./ledger-filters.ts";

const RUN = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

describe("[builder-ui] events and jobs filters", () => {
  test("the tab comes from the URL, and an unknown one falls back to events", () => {
    assert.equal(parseTab("jobs"), "jobs");
    assert.equal(parseTab("types"), "types");
    assert.equal(parseTab("events"), "events");
    assert.equal(parseTab("nope"), "events");
    assert.equal(parseTab(undefined), "events");
    assert.equal(parseTab(["jobs", "types"]), "jobs");
  });

  test("job filters: status, kind and run become a LedgerQuery with a page size", () => {
    assert.deepEqual(jobFilters({ status: "dead", kind: "webhook", run: RUN }), { query: { status: "dead", kind: "webhook", run: RUN, limit: 50 }, invalidRun: false });
  });

  test("a status the ledger doesn't have is dropped", () => {
    assert.deepEqual(jobFilters({ status: "sleeping" }).query, { limit: 50 });
  });

  test("a run filter that is not an id is not sent (the server refuses it), and is flagged", () => {
    const f = jobFilters({ run: "not-a-run" });
    assert.deepEqual(f.query, { limit: 50 });
    assert.equal(f.invalidRun, true);
  });

  test("event filters ignore status; kind is the event type", () => {
    assert.deepEqual(eventFilters({ status: "dead", kind: "order.shipped", run: RUN }).query, { kind: "order.shipped", run: RUN, limit: 50 });
  });

  test("blank and repeated values", () => {
    assert.deepEqual(jobFilters({ kind: "  ", status: ["failed", "dead"] }).query, { status: "failed", limit: 50 });
  });

  test("a ledger link keeps only the filters of its tab", () => {
    assert.equal(ledgerSearch("jobs", { status: "dead", run: RUN }), `?tab=jobs&status=dead&run=${RUN}`);
    assert.equal(ledgerSearch("events", { status: "dead", kind: "x.y" }), "?tab=events&kind=x.y");
    assert.equal(ledgerSearch("types", { kind: "x" }), "?tab=types");
  });

  test("the state comes from the URL: tab plus the filters as typed", () => {
    assert.deepEqual(ledgerStateFromParams({ tab: "jobs", status: "dead", run: "junk" }), { tab: "jobs", filters: { status: "dead", run: "junk" } });
    assert.deepEqual(ledgerStateFromParams({}), { tab: "events", filters: {} });
  });

  test("a change merges into the latest state, so two quick changes both apply", () => {
    const a = applyLedgerChange({ tab: "jobs", filters: {} }, { status: "dead" });
    const b = applyLedgerChange(a, { kind: "webhook" });
    assert.deepEqual(b, { tab: "jobs", filters: { status: "dead", kind: "webhook" } });
    assert.deepEqual(applyLedgerChange(b, { status: undefined }).filters, { kind: "webhook" });
    assert.equal(ledgerSearch(b.tab, b.filters), "?tab=jobs&status=dead&kind=webhook");
  });

  test("built queries are valid for the frozen LedgerQuerySchema", () => {
    assert.equal(LedgerQuerySchema.safeParse(jobFilters({ status: "dead", kind: "webhook", run: RUN }).query).success, true);
    assert.equal(LedgerQuerySchema.safeParse(eventFilters({ kind: "a.b", run: RUN }).query).success, true);
    assert.equal(LedgerQuerySchema.safeParse(jobFilters({}).query).success, true);
    assert.equal(CancelRunRequestSchema.safeParse({}).success, true);
  });

  test("statuses", () => {
    assert.deepEqual([...JOB_STATUSES], ["pending", "done", "failed", "dead"]);
  });
});
