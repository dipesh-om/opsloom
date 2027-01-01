import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { invalidateGroups } from "./group-cache.ts";
import { tk } from "./keys.ts";

describe("[ops-ui] group by cache", () => {
  test("a row change marks the table's group counts and, when grouped, its row lists stale", () => {
    const qc = new QueryClient();
    qc.setQueryData(tk.groups("t1", "c1", { f: "x" }), { values: [], partial: false });
    qc.setQueryData(tk.groups("t2", "c1"), { values: [], partial: false });
    qc.setQueryData(tk.rows("t1", { f: "x" }), { pages: [], pageParams: [] });
    const observer = new QueryObserver(qc, { queryKey: tk.groups("t1", "c1", { f: "x" }), queryFn: () => ({ values: [], partial: false }), staleTime: Infinity });
    const stop = observer.subscribe(() => {});
    assert.equal(invalidateGroups(qc, "t1"), true);
    stop();
    assert.equal(qc.getQueryState(tk.groups("t1", "c1", { f: "x" }))?.isInvalidated, true);
    assert.equal(qc.getQueryState(tk.groups("t2", "c1"))?.isInvalidated, false);
    assert.equal(qc.getQueryState(tk.rows("t1", { f: "x" }))?.isInvalidated, true);
  });

  test("a cached group query nobody shows any more does not make row lists refetch", () => {
    const qc = new QueryClient();
    qc.setQueryData(tk.groups("t1", "c1"), { values: [], partial: false }); // no observer: inactive
    qc.setQueryData(tk.rows("t1"), { pages: [], pageParams: [] });
    assert.equal(invalidateGroups(qc, "t1"), false);
    assert.equal(qc.getQueryState(tk.groups("t1", "c1"))?.isInvalidated, true);
    assert.equal(qc.getQueryState(tk.rows("t1"))?.isInvalidated, false);
  });

  test("a table never grouped keeps its row lists as they are", () => {
    const qc = new QueryClient();
    qc.setQueryData(tk.rows("t1"), { pages: [], pageParams: [] });
    invalidateGroups(qc, "t1");
    assert.equal(qc.getQueryState(tk.rows("t1"))?.isInvalidated, false);
  });
});
