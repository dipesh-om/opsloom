import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO, StateColumnLock, StateColumnLockInput } from "@wb/types";
import { createSaveChannel } from "./save-queue.ts";
import { displayedLocks, lockCounts, lockableColumns, locksGrid, locksSection, newestLocks, setLock, toLocks } from "./locks.ts";

const col = (id: string, type = "text", over: Partial<ColumnDTO> = {}) =>
  ({ id, key: id, label: id, type, position: 0, deletedAt: null, isSystem: false, ...over }) as unknown as ColumnDTO;
const lock = (stateKey: string, columnId: string, level: "read" | "hidden"): StateColumnLock => ({ workflowId: "wf", stateKey, columnId, level });

describe("[builder-ui] state column locks", () => {
  test("grid defaults to none and shows existing locks", () =>
    assert.deepEqual(locksGrid([{ key: "review" }], [col("c1"), col("c2")], [lock("review", "c1", "read")]), { review: { c1: "read", c2: "none" } }));

  test("setting none removes the lock; other locks are kept", () =>
    assert.deepEqual(setLock([lock("review", "c1", "read"), lock("done", "c2", "hidden")], "review", "c1", "none"), [{ stateKey: "done", columnId: "c2", level: "hidden" }]));

  test("status columns are never lockable", () => assert.ok(!("status_col" in locksGrid([{ key: "r" }], [col("status_col", "status")], []).r)));

  test("setting a level replaces the cell's lock and keeps every other one, in order", () => {
    const start = [lock("a", "c1", "read"), lock("b", "c1", "hidden")];
    assert.deepEqual(setLock(start, "a", "c1", "hidden"), [
      { stateKey: "a", columnId: "c1", level: "hidden" },
      { stateKey: "b", columnId: "c1", level: "hidden" },
    ]);
    assert.deepEqual(setLock(start, "b", "c2", "read"), [
      { stateKey: "a", columnId: "c1", level: "read" },
      { stateKey: "b", columnId: "c1", level: "hidden" },
      { stateKey: "b", columnId: "c2", level: "read" },
    ]);
  });

  test("the replacement list never carries the workflow id, and setting none on a cell without a lock changes nothing", () => {
    for (const l of setLock([lock("a", "c1", "read")], "a", "c2", "hidden")) assert.deepEqual(Object.keys(l).sort(), ["columnId", "level", "stateKey"]);
    assert.deepEqual(setLock([lock("a", "c1", "read")], "b", "c9", "none"), [{ stateKey: "a", columnId: "c1", level: "read" }]);
  });

  test("deleted columns are left out of the grid; locks on unknown cells are ignored by it", () => {
    const g = locksGrid([{ key: "a" }], [col("c1"), col("gone", "text", { deletedAt: "2026-01-01" })], [lock("a", "zzz", "read"), lock("ghost", "c1", "read")]);
    assert.deepEqual(g, { a: { c1: "none" } });
  });

  test("lock counts per state, and round-tripping the replacement list", () => {
    const locks = [lock("a", "c1", "read"), lock("a", "c2", "hidden"), lock("b", "c1", "read")];
    assert.deepEqual(lockCounts(locks), { a: 2, b: 1 });
    assert.deepEqual(lockCounts([]), {});
    assert.deepEqual(toLocks("wf", setLock(locks, "b", "c1", "none")), [lock("a", "c1", "read"), lock("a", "c2", "hidden")]);
  });

  test("system columns are not lockable", () => {
    assert.deepEqual(lockableColumns([col("c1"), col("sys", "text", { isSystem: true }), col("st", "status")]).map((c) => c.id), ["c1"]);
    assert.ok(!("sys" in locksGrid([{ key: "a" }], [col("sys", "text", { isSystem: true })], []).a));
  });

  test("the replacement list keeps locks the caller cannot see (hidden columns, unknown states)", () => {
    const others = [lock("a", "hidden_col", "hidden"), lock("gone", "c1", "read")];
    assert.deepEqual(setLock([...others, lock("a", "c1", "read")], "a", "c1", "none"), [
      { stateKey: "a", columnId: "hidden_col", level: "hidden" },
      { stateKey: "gone", columnId: "c1", level: "read" },
    ]);
  });

  test("the badge counts only locks the grid shows", () => {
    const locks = [lock("a", "c1", "read"), lock("a", "hidden_col", "hidden"), lock("gone", "c1", "read"), lock("a", "st", "read")];
    const cols = [col("c1"), col("st", "status")];
    assert.deepEqual(lockCounts(displayedLocks(locks, [{ key: "a" }], cols)), { a: 1 });
    assert.deepEqual(lockCounts(displayedLocks(locks, [{ key: "a" }], null)), { a: 3 }, "columns unknown yet: states only");
  });
});

describe("[builder-ui] state panel locks: newest list and permission", () => {
  test("an edit builds on the list being saved, not the server's older one (no earlier edit is dropped)", () => {
    const server = [lock("a", "c1", "read")];
    const channel = createSaveChannel<StateColumnLockInput[]>(() => new Promise<void>(() => {}), { delayMs: 0 });
    channel.push(setLock(server, "b", "c2", "hidden"), server);
    const base = newestLocks("wf", channel, server);
    assert.deepEqual(setLock(base, "a", "c3", "read").map((l) => `${l.stateKey}:${l.columnId}:${l.level}`), ["a:c1:read", "b:c2:hidden", "a:c3:read"]);
    assert.deepEqual(newestLocks("wf", createSaveChannel<StateColumnLockInput[]>(async () => {}), server), server);
    assert.deepEqual(newestLocks("wf", createSaveChannel<StateColumnLockInput[]>(async () => {}), null), []);
  });

  test("a second edit right after the first save landed still builds on it while the render holds the older server list", async () => {
    const server = [lock("a", "c1", "read")];
    const channel = createSaveChannel<StateColumnLockInput[]>(async () => {}, { delayMs: 0 });
    channel.push(setLock(newestLocks("wf", channel, server), "b", "c2", "hidden"), server);
    await channel.idle();
    const next = setLock(newestLocks("wf", channel, server), "a", "c3", "read");
    assert.deepEqual(next.map((l) => `${l.stateKey}:${l.columnId}:${l.level}`), ["a:c1:read", "b:c2:hidden", "a:c3:read"]);
  });

  test("a failed save while a newer edit waits (the section discards on error) does not bring back a lock another admin removed", async () => {
    let n = 0;
    let fail: (e: unknown) => void = () => {};
    const channel: ReturnType<typeof createSaveChannel<StateColumnLockInput[]>> = createSaveChannel<StateColumnLockInput[]>(
      () => (++n === 1 ? Promise.resolve() : new Promise<void>((_, rej) => (fail = rej))),
      { delayMs: 0, onError: () => channel.discard() },
    );
    const S0: StateColumnLock[] = [];
    channel.push(setLock(newestLocks("wf", channel, S0), "a", "c1", "read"), S0);
    await channel.idle();
    const S1: StateColumnLock[] = []; // the lock was removed by someone else
    channel.push(setLock(newestLocks("wf", channel, S1), "b", "c2", "hidden"), S1);
    channel.push(setLock(newestLocks("wf", channel, S1), "b", "c3", "hidden"), S1);
    await new Promise((r) => setTimeout(r, 5));
    fail(new Error("network"));
    await channel.idle();
    assert.deepEqual(newestLocks("wf", channel, S1), S1, "the server list, not the earlier confirmed one");
  });

  test("without manage_access the section is hidden whatever the table says", () => {
    assert.equal(locksSection(false, true, [col("c1")]), "hidden");
    assert.equal(locksSection(false, false, null), "hidden");
    assert.equal(locksSection(true, false, null), "unbound");
    assert.equal(locksSection(true, true, null), "loading");
    assert.equal(locksSection(true, true, [col("c1")]), "ready");
  });
});
