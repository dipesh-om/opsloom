import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { memoryPendingStore, serialPendingStore, type PendingEntry, type PendingStore } from "./pending-store.ts";

const entry = (uid: string, scope: string, savedAt = 1000, userId = "u1", workspaceId = "w1"): PendingEntry => ({ uid, userId, workspaceId, scope, key: "bumper", file: new Blob(["x"]), name: `${uid}.jpg`, type: "image/jpeg", savedAt });

describe("[ops-ui] pending photo store", () => {
  test("lists only the entries of one scope, oldest first, and removes by uid", async () => {
    const s = memoryPendingStore();
    await s.put(entry("b", "u1:t:r:c", 2000));
    await s.put(entry("a", "u1:t:r:c", 1000));
    await s.put(entry("x", "u2:t:r:c"));
    assert.deepEqual((await s.list("u1:t:r:c")).map((e) => e.uid), ["a", "b"]);
    await s.remove("a");
    await s.remove("missing");
    assert.deepEqual((await s.list("u1:t:r:c")).map((e) => e.uid), ["b"]);
  });

  test("prune drops entries older than the age, keeps the rest", async () => {
    const s = memoryPendingStore();
    await s.put(entry("old", "s", 1000));
    await s.put(entry("new", "s", 9000));
    await s.prune(5000, 10_000);
    assert.deepEqual((await s.list("s")).map((e) => e.uid), ["new"]);
  });

  test("removeScope drops one scope, clear drops all, purgeOtherUsers keeps this user's entries, in every workspace", async () => {
    const s = memoryPendingStore();
    await s.put(entry("a", "s1"));
    await s.put(entry("b", "s2"));
    await s.put(entry("c", "s2", 1000, "u2"));
    await s.put(entry("d", "s2", 1000, "u1", "w2"));
    await s.purgeOtherUsers("u1");
    // c (another user) is gone; d (same user, workspace w2) stays: opening workspace w1 must not delete it
    assert.deepEqual((await s.list("s2")).map((e) => e.uid), ["b", "d"]);
    await s.remove("d");
    await s.removeScope("s2");
    assert.deepEqual((await s.list("s2")).map((e) => e.uid), []);
    assert.deepEqual((await s.list("s1")).map((e) => e.uid), ["a"]);
    await s.clear();
    assert.deepEqual((await s.list("s1")).map((e) => e.uid), []);
  });

  test("serialised: a remove or Discard issued after a slow put is not overtaken by it", async () => {
    const inner = memoryPendingStore();
    const slow: PendingStore = {
      ...inner,
      put: async (e) => {
        await new Promise((r) => setTimeout(r, 20));
        await inner.put(e);
      },
    };
    const s = serialPendingStore(slow);
    void s.put(entry("a", "s"));
    void s.put(entry("b", "s"));
    const gone = s.remove("a");
    const wiped = s.removeScope("other");
    await Promise.all([gone, wiped]);
    assert.deepEqual((await s.list("s")).map((e) => e.uid), ["b"]);
    void s.put(entry("c", "s"));
    await s.removeScope("s");
    assert.deepEqual((await s.list("s")).map((e) => e.uid), []);
  });

  test("serialised: one failing operation does not block the next", async () => {
    const inner = memoryPendingStore();
    let n = 0;
    const s = serialPendingStore({ ...inner, put: async (e) => (n++ === 0 ? Promise.reject(new Error("quota")) : inner.put(e)) });
    await assert.rejects(s.put(entry("a", "s")));
    await s.put(entry("b", "s"));
    assert.deepEqual((await s.list("s")).map((e) => e.uid), ["b"]);
  });
});
