import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { tk } from "./keys.ts";
import { invalidateMyTasks, refetchFresh } from "./tasks-cache.ts";

describe("[ops-ui] my-tasks cache", () => {
  test("after Start or an action every my-tasks query (counts, waiting rows, the list) is stale, whatever workspace id the caller knows", async () => {
    const qc = new QueryClient();
    const keys = [tk.myTasks("w-uuid", { counts: true }), tk.myTasks("w-uuid", { waitingRows: "t1" }), tk.myTasks("w-uuid", { status: "open" })];
    for (const k of keys) qc.setQueryData(k, { items: [] });
    qc.setQueryData(tk.recentRuns("w-uuid"), { items: [] });
    await invalidateMyTasks(qc);
    for (const k of keys) assert.equal(qc.getQueryState(k)?.isInvalidated, true);
    assert.equal(qc.getQueryState(tk.recentRuns("w-uuid"))?.isInvalidated, false);
  });
  test("a workspace id limits it to that workspace", async () => {
    const qc = new QueryClient();
    qc.setQueryData(tk.myTasks("a", { counts: true }), { items: [] });
    qc.setQueryData(tk.myTasks("b", { counts: true }), { items: [] });
    await invalidateMyTasks(qc, "a");
    assert.equal(qc.getQueryState(tk.myTasks("a", { counts: true }))?.isInvalidated, true);
    assert.equal(qc.getQueryState(tk.myTasks("b", { counts: true }))?.isInvalidated, false);
  });

  /** A first fetch that is still running when the change happens was sent before it: it must not be the one that answers. */
  const race = async (invalidate: (qc: QueryClient, key: readonly unknown[]) => Promise<unknown>) => {
    const qc = new QueryClient();
    const key = tk.myTasks("w", { counts: true });
    let server = ["old"];
    const releases: (() => void)[] = [];
    const queryFn = () => {
      const seen = [...server]; // what the server holds when THIS request is sent
      return new Promise<string[]>((resolve) => releases.push(() => resolve(seen)));
    };
    const observer = new QueryObserver(qc, { queryKey: key, queryFn, retry: false });
    const unsub = observer.subscribe(() => {}); // an active query: the first (slow) fetch starts now
    assert.equal(releases.length, 1);
    server = ["old", "new task"]; // the run started while the first fetch is still in flight
    const done = invalidate(qc, key);
    await new Promise((r) => setTimeout(r, 0));
    for (const r of releases) r(); // both answer now
    await done;
    await new Promise((r) => setTimeout(r, 0));
    const data = qc.getQueryData<string[]>(key);
    const refetching = qc.isFetching({ queryKey: key });
    unsub();
    return { data, requests: releases.length, refetching };
  };
  test("a slow first fetch that began before the change does not swallow the invalidation (it is cancelled and read again)", async () => {
    const r = await race((qc) => invalidateMyTasks(qc, "w"));
    assert.deepEqual(r.data, ["old", "new task"]);
    assert.equal(r.requests, 2);
  });
  test("the realtime path refetches fresh the same way", async () => {
    const r = await race((qc, key) => refetchFresh(qc, key));
    assert.deepEqual(r.data, ["old", "new task"]);
  });
  test("without the cancel the invalidation joins the stale fetch (the bug this guards)", async () => {
    const r = await race((qc, key) => qc.invalidateQueries({ queryKey: key }));
    assert.deepEqual(r.data, ["old"]);
  });
});
