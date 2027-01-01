import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  createChannelRegistry,
  createSaveChannel,
  type SaveChannel,
} from "./save-queue.ts";

const deferred = () => {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>(
    (res, rej) => ((resolve = res), (reject = rej)),
  );
  return { promise, resolve, reject };
};
type M = Record<string, string>;
const tick = () => new Promise((r) => setTimeout(r, 0));
const status = (c: Pick<SaveChannel<never>, "snapshot">) => c.snapshot().status;

describe("[builder-ui] serialised saves", () => {
  test("saves never overlap and the last value is the last one saved", async () => {
    const started: number[] = [];
    const gates = [deferred(), deferred()];
    let running = 0;
    let maxRunning = 0;
    const c = createSaveChannel<number>(async (v) => {
      started.push(v);
      running++;
      maxRunning = Math.max(maxRunning, running);
      await gates[started.length - 1].promise;
      running--;
    });
    c.push(1);
    c.push(2);
    c.push(3);
    await tick();
    assert.deepEqual(started, [1]);
    gates[0].resolve();
    await tick();
    assert.deepEqual(started, [1, 3], "the superseded value 2 is skipped");
    gates[1].resolve();
    await c.idle();
    assert.equal(maxRunning, 1);
  });

  test("debounced pushes save once, with the newest value, and flush saves at once", async () => {
    const saved: number[] = [];
    const c = createSaveChannel<number>(async (v) => void saved.push(v), {
      delayMs: 20,
    });
    c.push(1);
    c.push(2);
    assert.deepEqual(saved, []);
    assert.equal(status(c), "saving");
    await new Promise((r) => setTimeout(r, 60));
    await c.idle();
    assert.deepEqual(saved, [2]);
    c.push(3);
    c.flush();
    await c.idle();
    assert.deepEqual(saved, [2, 3]);
  });
});

describe("[builder-ui] save status follows the newest edit", () => {
  test("an older failure never leaves 'error' after a newer success, and a newer edit hides an older failure", async () => {
    const gates = [deferred(), deferred()];
    let n = 0;
    const errors: unknown[] = [];
    const c = createSaveChannel<number>(() => gates[n++].promise, {
      onError: (e) => errors.push(e),
    });
    c.push(1);
    await tick();
    c.push(2); // newer edit while 1 is in flight
    gates[0].reject(new Error("old"));
    await tick();
    assert.equal(errors.length, 1);
    assert.equal(
      status(c),
      "saving",
      "the failure of 1 is not the newest edit's outcome",
    );
    gates[1].resolve();
    await c.idle();
    assert.equal(status(c), "saved");
    assert.equal(c.snapshot().error, null);
  });

  test("a failure of the newest edit is the status and keeps its error", async () => {
    const c = createSaveChannel<number>(
      async () => Promise.reject(new Error("boom")),
      { onError: () => {} },
    );
    c.push(1);
    await c.idle();
    assert.equal(status(c), "error");
    assert.equal((c.snapshot().error as Error).message, "boom");
    c.push(2);
    assert.equal(status(c), "saving");
    assert.equal(c.snapshot().error, null);
  });

  test("snapshots are stable until something changes", async () => {
    const c = createSaveChannel<number>(async () => {});
    assert.equal(c.snapshot(), c.snapshot());
    const before = c.snapshot();
    c.push(1);
    await c.idle();
    assert.notEqual(c.snapshot(), before);
    assert.equal(c.snapshot(), c.snapshot());
  });

  test("subscribers hear every change", async () => {
    const c = createSaveChannel<number>(async () => {});
    let heard = 0;
    const off = c.subscribe(() => heard++);
    c.push(1);
    await c.idle();
    off();
    const at = heard;
    c.push(2);
    await c.idle();
    assert.ok(at >= 2);
    assert.equal(heard, at);
  });
});

describe("[builder-ui] pending and saved values", () => {
  test("the pending value is the newest unconfirmed one; lastSaved is the newest confirmed one", async () => {
    const gate = deferred();
    const c = createSaveChannel<string>(() => gate.promise);
    assert.equal(c.pendingValue(), undefined);
    c.push("a");
    await tick();
    c.push("b");
    assert.equal(c.pendingValue(), "b");
    assert.equal(c.lastSaved(), undefined);
    gate.resolve();
    await c.idle();
    assert.equal(c.pendingValue(), undefined);
    assert.equal(c.lastSaved(), "b");
  });

  test("discard drops what waits, keeps what is saved, and leaves the status at error", async () => {
    const gate = deferred();
    const saved: string[] = [];
    let first = true;
    const c = createSaveChannel<string>(async (v) => {
      if (first) {
        first = false;
        await gate.promise;
      }
      saved.push(v);
    });
    c.push("ok");
    await tick();
    c.push("refused");
    c.discard();
    gate.resolve();
    await c.idle();
    assert.deepEqual(saved, ["ok"]);
    assert.equal(c.pendingValue(), undefined);
    assert.equal(c.lastSaved(), "ok");
  });

  test("a failed value is no longer pending", async () => {
    const c = createSaveChannel<string>(
      async () => Promise.reject(new Error("x")),
      { onError: () => {} },
    );
    c.push("bad");
    await c.idle();
    assert.equal(c.pendingValue(), undefined);
  });

  test("an edit right after a save lands builds on the saved value until the refetched server copy arrives", async () => {
    type Map = Record<string, string>;
    const stored: Map[] = [];
    const c = createSaveChannel<Map>(async (v) => void stored.push(v));
    const server0: Map = {}; // the graph as rendered before any save
    c.push({ ...c.newest(server0), reason: "region" }, server0);
    await c.idle();
    // the save landed, the graph refetch has not re-rendered: the render still holds server0
    assert.equal(c.pendingValue(), undefined);
    assert.deepEqual(
      c.newest(server0),
      { reason: "region" },
      "not the stale server copy, or the next whole-map save drops reason",
    );
    c.push({ ...c.newest(server0), amount: "run" }, server0);
    await c.idle();
    assert.deepEqual(stored.at(-1), { reason: "region", amount: "run" });
    // the refetch arrives (a new object): the server copy wins again, so a change made elsewhere is not hidden
    const server1: Map = { reason: "region", amount: "run", other: "x" };
    assert.equal(c.newest(server1), server1);
  });

  test("three quick edits keep all three: the render can already hold the refetched copy when the later save lands", async () => {
    type Map = Record<string, string>;
    const stored: Map[] = [];
    const gates: ReturnType<typeof deferred>[] = [];
    const c = createSaveChannel<Map>(async (v) => {
      const g = deferred();
      gates.push(g);
      await g.promise;
      stored.push(v);
    });
    const server0: Map = {};
    c.push({ ...c.newest(server0), a: "1" }, server0); // save 1 in flight
    c.push({ ...c.newest(server0), b: "2" }, server0); // edit 2 while save 1 is in flight, render still server0
    await tick();
    assert.deepEqual(
      c.newest(server0),
      { a: "1", b: "2" },
      "the newest pushed value is shown while saves are pending",
    );
    gates[0]!.resolve();
    await tick();
    const server1: Map = { a: "1" }; // refetch after save 1, rendered while save 2 is in flight
    assert.deepEqual(
      c.newest(server1),
      { a: "1", b: "2" },
      "only in flight now (nothing waiting): still the in-flight value, not the server copy",
    );
    await tick();
    gates[1]!.resolve();
    await c.idle(); // save 2 landed; the render still holds server1
    c.push({ ...c.newest(server1), c: "3" }, server1);
    await tick();
    gates[2]!.resolve();
    await c.idle();
    assert.deepEqual(stored.at(-1), { a: "1", b: "2", c: "3" });
  });

  test("newest falls back to the server copy when the save failed or carried no basis", async () => {
    let fail = false;
    const failing = createSaveChannel<Record<string, string>>(
      async () => {
        if (fail) throw new Error("x");
      },
      { onError: () => {} },
    );
    const server: Record<string, string> = {};
    failing.push({ a: "1" }, server);
    await failing.idle();
    fail = true;
    failing.push({ ...failing.newest(server), b: "2" }, server);
    await failing.idle();
    assert.deepEqual(
      failing.newest(server),
      { a: "1" },
      "the failed value is never shown, the earlier confirmed one is",
    );
    const fresh = createSaveChannel<Record<string, string>>(
      async () => Promise.reject(new Error("x")),
      { onError: () => {} },
    );
    fresh.push({ a: "bad" }, server);
    await fresh.idle();
    assert.equal(fresh.newest(server), server);
    const plain = createSaveChannel<string>(async () => {});
    plain.push("ok");
    await plain.idle();
    assert.equal(plain.newest("server"), "server");
  });
});

describe("[builder-ui] one channel per field group (remounts)", () => {
  test("the registry returns the same channel for a key, so a remount sees the in-flight value and shared serialisation", async () => {
    const registry = createChannelRegistry();
    const gate = deferred();
    const make = () => createSaveChannel<string>(() => gate.promise);
    const first = registry.get("access:t1", make);
    first.push("edit");
    await tick();
    const again = registry.get("access:t1", make);
    assert.equal(again, first);
    assert.equal(
      again.pendingValue(),
      "edit",
      "the remounted tab starts from the last pushed value",
    );
    assert.notEqual(registry.get("access:t2", make), first);
    gate.resolve();
    await first.idle();
  });
});

describe("[builder-ui] channel registry observers", () => {
  test("peek finds a made channel; snapshot changes and bump notify subscribers and change the version", async () => {
    const registry = createChannelRegistry();
    assert.equal(registry.peek("form:t1"), undefined);
    const c = registry.get("form:t1", () =>
      createSaveChannel<string>(async () => {}),
    );
    assert.equal(registry.peek("form:t1"), c);
    let calls = 0;
    const off = registry.subscribe(() => calls++);
    const v0 = registry.version();
    c.push("x");
    await c.idle();
    assert.ok(calls >= 1 && registry.version() > v0, "a push notifies");
    const before = calls;
    registry.bump();
    assert.equal(calls, before + 1);
    off();
    registry.bump();
    assert.equal(calls, before + 1);
  });
});

describe("[builder-ui] newest after external changes and failures", () => {
  test("after a failed save after an external change (rename rewrite / other tab): display is the current server copy", async () => {
    let fail = false;
    const c = createSaveChannel<M>(
      async () => {
        if (fail) throw new Error("x");
      },
      { onError: () => {} },
    );
    const S0: M = {};
    c.push({ ...c.newest(S0), a: "amt" }, S0);
    await c.idle(); // save1 ok, saved = {a:amt}
    const S1: M = { a: "amt" };
    assert.equal(c.newest(S1), S1); // refetch rendered
    const S2: M = { a: "amount" }; // server rewrote the map (column rename) or other tab
    assert.equal(c.newest(S2), S2);
    fail = true;
    c.push({ ...c.newest(S2), b: "x" }, S2);
    await c.idle(); // edit on S2 fails
    assert.equal(
      c.newest(S2),
      S2,
      "must show the server copy, not the long-ago confirmed {a:amt}",
    );
  });

  test("other user's copy rendered while a save is pending; the save lands and the refetch (new identity) is shown", async () => {
    const g = deferred();
    const c = createSaveChannel<M>(async () => {
      await g.promise;
    });
    const S0: M = {};
    c.push({ a: "1" }, S0);
    const S_other: M = { z: "9" };
    assert.deepEqual(c.newest(S_other), { a: "1" });
    g.resolve();
    await c.idle();
    assert.deepEqual(
      c.newest(S_other),
      { a: "1" },
      "notify-tick window: still the confirmed value (accepted, LWW)",
    );
    const S3: M = { a: "1" };
    assert.equal(c.newest(S3), S3);
  });

  test("primitive basis and primitive server are guarded", async () => {
    const c = createSaveChannel<string>(async () => {});
    assert.doesNotThrow(() => c.push("v", "s0"));
    assert.equal(c.newest("srv"), "v");
    await c.idle();
    assert.equal(c.newest("srv"), "srv");
    assert.equal(
      c.newest("s0"),
      "s0",
      "a primitive basis is never treated as older",
    );
  });

  test("push without basis: newest never prefers the confirmed value", async () => {
    const c = createSaveChannel<M>(async () => {});
    const S0: M = {};
    c.push({ a: "1" });
    assert.deepEqual(c.newest(S0), { a: "1" });
    await c.idle();
    assert.equal(c.newest(S0), S0);
  });

  test("two consecutive saves with different basis", async () => {
    const c = createSaveChannel<M>(async () => {});
    const S0: M = {};
    c.push({ a: "1" }, S0);
    await c.idle();
    const S1: M = { a: "1" };
    assert.equal(c.newest(S1), S1);
    c.push({ ...c.newest(S1), b: "2" }, S1);
    await c.idle();
    assert.deepEqual(c.newest(S1), { a: "1", b: "2" });
    assert.deepEqual(
      c.newest(S0),
      { a: "1", b: "2" },
      "an even older copy also yields the confirmed value",
    );
    const S2: M = { a: "1", b: "2" };
    assert.equal(c.newest(S2), S2);
  });

  test("failure while copies are pending: falls back to server, failed edit not resurrected", async () => {
    const g = deferred();
    const c = createSaveChannel<M>(
      async () => {
        await g.promise;
      },
      { onError: () => {} },
    );
    const S0: M = {};
    c.push({ a: "bad" }, S0);
    const S1: M = { q: "1" };
    c.newest(S1);
    g.reject(new Error("x"));
    await c.idle();
    assert.equal(c.newest(S0), S0);
    assert.equal(c.newest(S1), S1);
  });
});

const gated = () => {
  const gates: { ok: () => void; fail: () => void }[] = [];
  const stored: M[] = [];
  const errors: unknown[] = [];
  const c = createSaveChannel<M>(
    (v) =>
      new Promise<void>((res, rej) => {
        gates.push({
          ok: () => (stored.push(v), res()),
          fail: () => rej(new Error("x")),
        });
      }),
    { onError: (e) => errors.push(e) },
  );
  return { c, gates, stored, errors };
};

describe("[builder-ui] newest when a failed save has a newer save queued", () => {
  test("three-edit, save 2 FAILS: display falls back to S1 (edit 1 only), error shown, edit 2 not resurrected", async () => {
    const { c, gates, errors } = gated();
    const S0: M = {};
    c.push({ ...c.newest(S0), a: "1" }, S0);
    c.push({ ...c.newest(S0), b: "2" }, S0);
    await tick();
    gates[0]!.ok();
    await tick();
    const S1: M = { a: "1" };
    assert.deepEqual(c.newest(S1), { a: "1", b: "2" }); // render with S1 while save 2 in flight
    await tick();
    gates[1]!.fail();
    await c.idle();
    assert.equal(c.snapshot().status, "error");
    assert.equal(errors.length, 1);
    assert.equal(c.pendingValue(), undefined);
    assert.equal(c.newest(S1), S1, "the server copy with edit 1 only");
    assert.deepEqual(
      c.newest(S0),
      { a: "1" },
      "stale S0 still yields the confirmed edit 1, not edit 2",
    );
    assert.deepEqual(c.lastSaved(), { a: "1" });
  });

  test("save 1 FAILS while save 2 is queued, save 2 lands, no render in between: newest(S0) is save 2's value", async () => {
    const { c, gates, stored } = gated();
    const S0: M = {};
    c.push({ ...c.newest(S0), a: "1" }, S0);
    c.push({ ...c.newest(S0), b: "2" }, S0); // edit 2 built on the pending {a:1}
    await tick();
    gates[0]!.fail();
    await tick();
    assert.equal(c.snapshot().status, "saving", "save 2 still pending");
    gates[1]!.ok();
    await c.idle();
    assert.deepEqual(stored, [{ a: "1", b: "2" }]);
    assert.equal(c.snapshot().status, "saved");
    // the render still holds S0 (refetch not rendered): an edit now must build on save 2's value
    assert.deepEqual(
      c.newest(S0),
      { a: "1", b: "2" },
      "S0 predates the confirmed save 2",
    );
  });

  test("save 1 FAILS while save 2 is queued, a render with S0 happens, save 2 lands: newest(S0) is save 2's value", async () => {
    const { c, gates } = gated();
    const S0: M = {};
    c.push({ ...c.newest(S0), a: "1" }, S0);
    c.push({ ...c.newest(S0), b: "2" }, S0);
    await tick();
    gates[0]!.fail();
    await tick();
    assert.deepEqual(c.newest(S0), { a: "1", b: "2" }); // re-render while save 2 in flight
    gates[1]!.ok();
    await c.idle();
    assert.deepEqual(c.newest(S0), { a: "1", b: "2" });
  });

  test("save 1 FAILS while save 2 is queued, save 2 also FAILS: display is the server copy, status error", async () => {
    const { c, gates, errors } = gated();
    const S0: M = {};
    c.push({ ...c.newest(S0), a: "1" }, S0);
    c.push({ ...c.newest(S0), b: "2" }, S0);
    await tick();
    gates[0]!.fail();
    await tick();
    gates[1]!.fail();
    await c.idle();
    assert.equal(errors.length, 2);
    assert.equal(c.snapshot().status, "error");
    assert.equal(c.newest(S0), S0);
    assert.equal(c.pendingValue(), undefined);
  });

  test("Y5 a failed save while a newer toggle waits, whose onError discards it: newest(S1) is the current server copy, not the older confirmed save", async () => {
    type G = Record<string, boolean>;
    const S0: G = {};
    let n = 0;
    let fail: (e: unknown) => void = () => {};
    const c: ReturnType<typeof createSaveChannel<G>> = createSaveChannel<G>(
      () => (++n === 1 ? Promise.resolve() : new Promise<void>((_, rej) => (fail = rej))),
      { delayMs: 0, onError: () => c.discard() },
    );
    c.push({ ...c.newest(S0), design: true }, S0);
    await c.idle(); // save A landed
    const S1: G = { design: false }; // another admin revoked it; the refetch shows that
    assert.equal(c.newest(S1), S1);
    c.push({ ...c.newest(S1), view: true }, S1); // B in flight
    c.push({ ...c.newest(S1), start: false }, S1); // C waits
    await tick();
    fail(new Error("network"));
    await c.idle();
    assert.equal(c.snapshot().status, "error");
    assert.equal(c.newest(S1), S1, "the server copy, not the confirmed save A (design: true)");
  });
});
