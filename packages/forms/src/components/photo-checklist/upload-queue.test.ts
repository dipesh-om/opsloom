import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createUploadQueue, RetryAfterError, type QueueItem } from "./upload-queue.ts";

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const file = (name: string) => ({ name }) as unknown as File;

describe("[ops-ui] photo upload queue", () => {
  test("runs at most `concurrency` uploads at once and starts the next when one finishes", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<{ path: string }>>>();
    const q = createUploadQueue<{ path: string }>({
      concurrency: 2,
      upload: (f) => {
        const d = deferred<{ path: string }>();
        gates.set(f.name, d);
        return d.promise;
      },
    });
    for (const n of ["a", "b", "c"]) q.add("bumper", file(n));
    await tick();
    assert.deepEqual(q.items().map((i) => i.state), ["uploading", "uploading", "queued"]);
    gates.get("a")!.resolve({ path: "p/a" });
    await tick();
    assert.deepEqual(q.items().map((i) => i.state), ["done", "uploading", "uploading"]);
    assert.equal(q.items()[0]!.result?.path, "p/a");
  });

  test("a failed upload keeps its file, shows the message, and retry runs it again", async () => {
    let calls = 0;
    const q = createUploadQueue<{ path: string }>({
      concurrency: 1,
      upload: async () => {
        if (++calls === 1) throw new Error("The upload failed.");
        return { path: "p/ok" };
      },
    });
    const id = q.add("plate", file("x"));
    await tick();
    const failed = q.items()[0] as QueueItem<{ path: string }>;
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "The upload failed.");
    q.retry(id);
    await tick();
    assert.equal(q.items()[0]!.state, "done");
    assert.equal(calls, 2);
  });

  test("remove drops a queued, failed or done item; a running one is cancelled and never reports done", async () => {
    const d = deferred<{ path: string }>();
    const q = createUploadQueue<{ path: string }>({ concurrency: 1, upload: () => d.promise });
    const running = q.add("a", file("1"));
    const waiting = q.add("a", file("2"));
    await tick();
    q.remove(waiting);
    q.remove(running);
    d.resolve({ path: "late" });
    await tick();
    assert.deepEqual(q.items(), []);
  });

  test("subscribers hear every change and can unsubscribe; pending() counts what is not settled", async () => {
    const d = deferred<{ path: string }>();
    const q = createUploadQueue<{ path: string }>({ concurrency: 1, upload: () => d.promise });
    let heard = 0;
    const off = q.subscribe(() => heard++);
    q.add("a", file("1"));
    await tick();
    assert.equal(q.pending(), 1);
    assert.ok(heard >= 2); // added, then uploading
    d.resolve({ path: "p" });
    await tick();
    assert.equal(q.pending(), 0);
    off();
    const before = heard;
    q.add("a", file("2"));
    assert.equal(heard, before);
  });

  test("items are a stable snapshot until something changes (useSyncExternalStore-safe)", async () => {
    const q = createUploadQueue<{ path: string }>({ concurrency: 1, upload: async () => ({ path: "p" }) });
    const a = q.items();
    assert.equal(q.items(), a);
    q.add("a", file("1"));
    assert.notEqual(q.items(), a);
  });

  test("a removed running upload is aborted and never reaches onDone, even if it finishes later", async () => {
    const d = deferred<{ path: string }>();
    let signal!: AbortSignal;
    const done: string[] = [];
    const q = createUploadQueue<{ path: string }>({
      concurrency: 1,
      upload: (_f, _k, s) => ((signal = s), d.promise),
      onDone: (_i, r) => void done.push(r.path),
    });
    const id = q.add("a", file("1"));
    await tick();
    q.remove(id);
    assert.equal(signal.aborted, true);
    d.resolve({ path: "late" });
    await tick();
    assert.deepEqual(done, []);
  });

  test("onDone runs once for a live upload, before the item is removed by the caller", async () => {
    const done: string[] = [];
    const q = createUploadQueue<{ path: string }>({
      concurrency: 1,
      upload: async () => ({ path: "p/1" }),
      onDone: (i, r) => (done.push(r.path), q.remove(i.id)),
    });
    q.add("a", file("1"));
    await tick();
    assert.deepEqual(done, ["p/1"]);
    assert.deepEqual(q.items(), []);
  });
});

describe("[ops-ui] photo upload queue: offline and persistence hooks", () => {
  test("while the gate is closed nothing starts; kick() starts the waiting items once it opens", async () => {
    let open = false;
    let started = 0;
    const q = createUploadQueue<{ path: string }>({
      gate: () => open,
      upload: async () => ((started++), { path: "p" }),
    });
    q.add("bumper", file("a"));
    await tick();
    assert.equal(started, 0);
    assert.deepEqual(q.items().map((i) => i.state), ["queued"]);
    open = true;
    q.kick();
    await tick();
    assert.equal(started, 1);
    assert.deepEqual(q.items().map((i) => i.state), ["done"]);
  });

  test("an upload that fails while the gate is closed goes back to waiting, not to failed", async () => {
    let open = true;
    let calls = 0;
    const q = createUploadQueue<{ path: string }>({
      gate: () => open,
      upload: async () => {
        calls++;
        open = false; // the connection drops mid-upload
        throw new Error("network");
      },
    });
    q.add("bumper", file("a"));
    await tick();
    assert.deepEqual(q.items().map((i) => i.state), ["queued"]);
    assert.equal(q.items()[0]!.error, undefined);
    open = true;
    q.kick();
    await tick();
    assert.equal(calls, 2);
  });

  test("a failure while online stays failed, and retryAll() requeues every failed item", async () => {
    let fail = true;
    const q = createUploadQueue<{ path: string }>({ upload: async () => (fail ? Promise.reject(new Error("boom")) : { path: "p" }) });
    q.add("a", file("1"));
    q.add("a", file("2"));
    await tick();
    assert.deepEqual(q.items().map((i) => i.state), ["failed", "failed"]);
    fail = false;
    q.retryAll();
    await tick();
    assert.deepEqual(q.items().map((i) => i.state), ["done", "done"]);
  });

  test("items carry a uid (given or generated); an existing uid is not added twice; onRemoved fires once per removal", async () => {
    const removed: string[] = [];
    const q = createUploadQueue<{ path: string }>({ gate: () => false, upload: async () => ({ path: "p" }), onRemoved: (i) => removed.push(i.uid) });
    const a = q.add("s", file("a"), "uid-a");
    const dup = q.add("s", file("a"), "uid-a");
    const b = q.add("s", file("b"));
    assert.equal(a, dup);
    assert.equal(q.items().length, 2);
    assert.equal(q.items()[0]!.uid, "uid-a");
    assert.ok(q.items()[1]!.uid.length > 8);
    q.remove(a);
    q.remove(a);
    q.remove(b);
    assert.equal(removed.length, 2);
    assert.equal(removed[0], "uid-a");
  });

  test("a rate-limited upload (429 with a Retry-After) waits and runs once more: shown as waiting, never as failed, and it ends uploaded", async () => {
    let calls = 0;
    const q = createUploadQueue<{ path: string }>({
      concurrency: 1,
      upload: async () => {
        if (++calls === 1) throw new RetryAfterError(20);
        return { path: "p/ok" };
      },
    });
    q.add("bumper", file("a"));
    await tick();
    assert.deepEqual(q.items().map((i) => i.state), ["queued"]); // waiting for the Retry-After: not started again yet, not failed
    assert.equal(calls, 1);
    assert.equal(q.pending(), 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls, 2);
    assert.deepEqual(q.items().map((i) => i.state), ["done"]);
    assert.equal(q.items()[0]!.result?.path, "p/ok");
  });

  test("a second 429 is the failed state with its retry button, and the retry gets its own one wait", async () => {
    let calls = 0;
    const q = createUploadQueue<{ path: string }>({
      concurrency: 1,
      upload: async () => {
        calls++;
        if (calls <= 2) throw new RetryAfterError(10, "Too many requests: try again shortly.");
        return { path: "p/ok" };
      },
    });
    q.add("bumper", file("a"));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls, 2); // one wait, one retry: no more
    assert.equal(q.items()[0]!.state, "failed");
    assert.equal(q.items()[0]!.error, "Too many requests: try again shortly.");
    q.retry(q.items()[0]!.id);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(q.items()[0]!.state, "done");
  });

  test("removing an item that waits for its Retry-After cancels the retry", async () => {
    let calls = 0;
    const q = createUploadQueue<{ path: string }>({
      concurrency: 1,
      upload: async () => {
        calls++;
        throw new RetryAfterError(20);
      },
    });
    const id = q.add("bumper", file("a"));
    await tick();
    q.remove(id);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls, 1);
    assert.equal(q.items().length, 0);
  });

  test("RetryAfterError keeps the wait between 0 and 10 s, and 1 s when the server sent none", () => {
    assert.equal(new RetryAfterError(60_000).retryAfterMs, 10_000);
    assert.equal(new RetryAfterError(-5).retryAfterMs, 0);
    assert.equal(RetryAfterError.fromSeconds(2.4).retryAfterMs, 2400);
    assert.equal(RetryAfterError.fromSeconds(undefined).retryAfterMs, 1000);
  });
});
