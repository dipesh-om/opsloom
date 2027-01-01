import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { PlatformHttpError, type PutUserTableStateRequest, type UserTableState } from "@wb/types";
import type { PlatformClient } from "../platform/client.ts";
import { tk } from "./keys.ts";
import { bodyFor, saveUserState, userStateSettled, withPendingSaves } from "./user-state-saver.ts";

const T = "t1";
const saved: UserTableState = {
  tableId: T,
  userId: "u1",
  filters: [{ column: "stage", op: "in", value: ["a"] }],
  sort: { column: "amount", dir: "desc" },
  sorts: [{ column: "amount", dir: "desc" }],
  search: "apple",
  columns: [{ key: "amount", position: 0, width: 100 }],
  groupBy: null,
  viewId: "v1",
  updatedAt: "2026-09-30T00:00:00Z",
};

function fake(handler: (body: PutUserTableStateRequest, n: number) => Promise<UserTableState> | UserTableState) {
  const calls: PutUserTableStateRequest[] = [];
  const platform = {
    put: async (_path: string, body: PutUserTableStateRequest) => {
      calls.push(body);
      return handler(body, calls.length);
    },
  } as unknown as PlatformClient;
  return { platform, calls };
}
const echo = (body: PutUserTableStateRequest): UserTableState => ({ ...saved, ...body });

function client(data: UserTableState | null | "unloaded"): QueryClient {
  const qc = new QueryClient();
  if (data !== "unloaded") qc.setQueryData(tk.userState(T), data);
  return qc;
}

describe("[ops-ui] user state saver", () => {
  test("withheld until the state was read once", async () => {
    const qc = client("unloaded");
    const { platform, calls } = fake(echo);
    assert.equal(saveUserState(qc, platform, T, { columns: [] }), false);
    await userStateSettled(qc, T);
    assert.equal(calls.length, 0);
  });

  test("a layout save is a full PUT of the last saved state with only the columns changed", async () => {
    const qc = client(saved);
    const { platform, calls } = fake(echo);
    const columns = [{ key: "stage", position: 0, hidden: true }];
    assert.equal(saveUserState(qc, platform, T, { columns }), true);
    await userStateSettled(qc, T);
    assert.deepEqual(calls, [{ filters: saved.filters, sorts: saved.sorts, search: saved.search, columns, groupBy: null, viewId: "v1" }]);
    assert.deepEqual((qc.getQueryData(tk.userState(T)) as UserTableState).columns, columns);
  });

  test("no saved state yet: defaults, then the patch", () => {
    assert.deepEqual(bodyFor(null, { search: "x" }), { filters: [], sort: null, search: "x", columns: [], groupBy: null, viewId: null });
  });

  test("saves never overlap, and the second builds on what the first saved", async () => {
    const qc = client(saved);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { platform, calls } = fake(async (body, n) => {
      if (n === 1) await gate;
      return echo(body);
    });
    saveUserState(qc, platform, T, { columns: [{ key: "stage", position: 0 }] });
    saveUserState(qc, platform, T, { filters: [] });
    saveUserState(qc, platform, T, { sorts: [] });
    assert.equal(calls.length, 1); // the others wait
    const pending = withPendingSaves(qc, T, saved)!;
    assert.deepEqual([pending.filters, pending.sorts], [[], []]); // a reader sees them
    release();
    await userStateSettled(qc, T);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { filters: [], sort: null, search: "apple", columns: [{ key: "stage", position: 0 }], groupBy: null, viewId: "v1" });
  });

  test("not_found (a view the caller can no longer read) is retried once without the view", async () => {
    const qc = client(saved);
    const { platform, calls } = fake((body, n) => {
      if (n === 1) throw new PlatformHttpError(404, "not_found", "Not found");
      return echo(body);
    });
    saveUserState(qc, platform, T, { columns: [] });
    await userStateSettled(qc, T);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.viewId, "v1");
    assert.deepEqual({ ...calls[1], viewId: "v1" }, calls[0]);
    assert.equal(calls[1]!.viewId, null);
    assert.equal((qc.getQueryData(tk.userState(T)) as UserTableState).viewId, null);
  });

  test("the caller is told which view could no longer be read", async () => {
    const qc = client(saved);
    const { platform } = fake((body, n) => {
      if (n === 1) throw new PlatformHttpError(404, "not_found", "Not found");
      return echo(body);
    });
    const gone: string[] = [];
    saveUserState(qc, platform, T, { columns: [] }, { onViewGone: (id) => gone.push(id) });
    await userStateSettled(qc, T);
    assert.deepEqual(gone, ["v1"]);
  });

  test("not_found without a view reference is not retried; other failures do not throw", async () => {
    const qc = client({ ...saved, viewId: null });
    const { platform, calls } = fake(() => {
      throw new PlatformHttpError(404, "not_found", "Not found");
    });
    saveUserState(qc, platform, T, { columns: [] });
    await userStateSettled(qc, T);
    assert.equal(calls.length, 1);
    const boom = fake(() => {
      throw new Error("network");
    });
    saveUserState(qc, boom.platform, T, { columns: [] });
    await userStateSettled(qc, T);
    assert.equal(boom.calls.length, 1);
  });

  test("a null saved state (first visit) saves defaults plus the patch", async () => {
    const qc = client(null);
    const { platform, calls } = fake(echo);
    saveUserState(qc, platform, T, { filters: [{ column: "stage", op: "in", value: ["b"] }] });
    await userStateSettled(qc, T);
    assert.deepEqual(calls[0], { filters: [{ column: "stage", op: "in", value: ["b"] }], sort: null, search: null, columns: [], groupBy: null, viewId: null });
  });
});
