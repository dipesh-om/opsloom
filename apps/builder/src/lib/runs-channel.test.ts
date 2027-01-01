import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { qk } from "./query-keys.ts";
import { createRunsChannels, createSocketClient, runsEventKeys, type ChannelLike, type ClientLike, type RunsListener } from "./runs-channel.ts";

const WS = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a00";
const tick = () => new Promise<void>((r) => setImmediate(r));

class FakeChannel implements ChannelLike {
  handlers = new Map<string, (m: { payload: unknown }) => void>();
  statusCb: ((s: string) => void) | null = null;
  readonly topic: string;
  readonly opts: unknown;
  constructor(topic: string, opts: unknown) {
    this.topic = topic;
    this.opts = opts;
  }
  on(_type: "broadcast", filter: { event: string }, cb: (m: { payload: unknown }) => void) {
    this.handlers.set(filter.event, cb);
    return this;
  }
  subscribe(cb: (s: string) => void) {
    this.statusCb = cb;
    return this;
  }
  emit(event: string, payload: unknown) {
    this.handlers.get(event)?.({ payload });
  }
  status(s: string) {
    this.statusCb?.(s);
  }
}

function setup(opts: { holdAuth?: boolean } = {}) {
  const authWaiters: (() => void)[] = [];
  const channels: FakeChannel[] = [];
  const removed: FakeChannel[] = [];
  let authCalls = 0;
  const client: ClientLike = {
    channel: (topic, opts) => {
      const c = new FakeChannel(topic, opts);
      channels.push(c);
      return c;
    },
    removeChannel: async (c) => void removed.push(c as FakeChannel),
    realtime: { setAuth: () => { authCalls++; return opts.holdAuth ? new Promise<void>((r) => authWaiters.push(r)) : Promise.resolve(); } },
  };
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const manager = createRunsChannels(client, {
    teardownDelayMs: 50,
    schedule: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => void (t.live = false);
    },
  });
  const flush = () => {
    for (const t of timers.splice(0)) if (t.live) t.fn();
  };
  return { channels, removed, manager, flush, auth: () => authCalls, releaseAuth: () => authWaiters.splice(0).forEach((r) => r()) };
}

function listener() {
  const log: string[] = [];
  const events: unknown[] = [];
  const l: RunsListener = {
    onEvent: (e) => void events.push(e),
    onSubscribed: () => void log.push("subscribed"),
    onStatus: (s) => void log.push(`status:${s}`),
  };
  return { l, log, events };
}

describe("[builder-ui] runs realtime channel", () => {
  test("one private channel on ws:<id>:runs listening for run_changed and job_changed, authorised first", async () => {
    const { channels, manager, auth } = setup();
    manager.acquire(WS, listener().l);
    await tick();
    assert.equal(channels.length, 1);
    assert.equal(channels[0].topic, `ws:${WS}:runs`);
    assert.deepEqual(channels[0].opts, { config: { private: true } });
    assert.deepEqual([...channels[0].handlers.keys()].sort(), ["job_changed", "run_changed"]);
    assert.equal(auth(), 1);
    assert.ok(channels[0].statusCb, "subscribed");
  });

  test("two screens share one channel and both get the events", async () => {
    const { channels, manager } = setup();
    const a = listener();
    const b = listener();
    manager.acquire(WS, a.l);
    manager.acquire(WS, b.l);
    await tick();
    assert.equal(channels.length, 1);
    channels[0].emit("run_changed", { run_id: "r1", lsn: "0/1" });
    assert.equal(a.events.length, 1);
    assert.equal(b.events.length, 1);
    assert.deepEqual(a.events[0], { event: "run_changed", payload: { run_id: "r1", lsn: "0/1" } });
  });

  test("React strict mode: release and acquire in the same tick keeps the channel and never removes it", async () => {
    const { channels, removed, manager, flush } = setup();
    const first = manager.acquire(WS, listener().l);
    await tick();
    first();
    manager.acquire(WS, listener().l);
    flush();
    await tick();
    assert.equal(channels.length, 1);
    assert.equal(removed.length, 0);
  });

  test("releasing the last listener removes the channel once, after the grace delay", async () => {
    const { channels, removed, manager, flush } = setup();
    const release = manager.acquire(WS, listener().l);
    await tick();
    release();
    release(); // idempotent
    assert.equal(removed.length, 0, "not yet: a remount may follow");
    flush();
    await tick();
    assert.deepEqual(removed, [channels[0]]);
    manager.acquire(WS, listener().l);
    await tick();
    assert.equal(channels.length, 2, "a later screen opens a fresh channel");
  });

  test("a screen released before the channel was joined never opens one", async () => {
    const { channels, manager, flush } = setup();
    const release = manager.acquire(WS, listener().l);
    release();
    flush();
    await tick();
    assert.equal(channels.length, 0);
  });

  test("released while authorising, re-acquired inside the grace window: the channel still joins (once)", async () => {
    const { channels, manager, releaseAuth, flush } = setup({ holdAuth: true });
    const first = manager.acquire(WS, listener().l);
    first();
    // still authorising; the screen comes back before the join ran
    const again = listener();
    manager.acquire(WS, again.l);
    await tick(); // setAuth is now pending
    releaseAuth();
    await tick();
    flush();
    await tick();
    assert.equal(channels.length, 1);
    channels[0].status("SUBSCRIBED");
    assert.ok(again.log.includes("status:live"));
  });

  test("the join gave up (nobody listening), then a screen returns inside the grace window: it joins now", async () => {
    const { channels, manager, releaseAuth, removed } = setup({ holdAuth: true });
    const first = manager.acquire(WS, listener().l);
    first();
    await tick(); // setAuth is now pending
    releaseAuth();
    await tick();
    assert.equal(channels.length, 0, "nobody was listening when authorisation finished");
    const again = listener();
    manager.acquire(WS, again.l);
    await tick();
    releaseAuth();
    await tick();
    assert.equal(channels.length, 1);
    assert.equal(removed.length, 0);
    channels[0].status("SUBSCRIBED");
    assert.ok(again.log.includes("subscribed"));
  });

  test("a released listener hears nothing more", async () => {
    const { channels, manager } = setup();
    const a = listener();
    const b = listener();
    const releaseA = manager.acquire(WS, a.l);
    manager.acquire(WS, b.l);
    await tick();
    releaseA();
    channels[0].emit("job_changed", { job_id: "j" });
    assert.equal(a.events.length, 0);
    assert.equal(b.events.length, 1);
  });

  test("every (re)join tells the listener to refetch, so a gap in events never leaves stale data", async () => {
    const { channels, manager } = setup();
    const a = listener();
    manager.acquire(WS, a.l);
    await tick();
    const c = channels[0];
    c.status("SUBSCRIBED");
    c.status("CHANNEL_ERROR");
    c.status("SUBSCRIBED");
    assert.deepEqual(a.log, ["status:connecting", "status:live", "subscribed", "status:offline", "status:live", "subscribed"]);
  });

  test("a listener that joins an already-live channel is told it is live, and refetches on its own", async () => {
    const { channels, manager } = setup();
    manager.acquire(WS, listener().l);
    await tick();
    channels[0].status("SUBSCRIBED");
    const late = listener();
    manager.acquire(WS, late.l);
    assert.deepEqual(late.log, ["status:live"]);
  });

  test("workspaces do not share channels", async () => {
    const { channels, manager } = setup();
    manager.acquire(WS, listener().l);
    manager.acquire("0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a99", listener().l);
    await tick();
    assert.equal(channels.length, 2);
  });

  test("a listener that throws does not break the others", async () => {
    const { channels, manager } = setup();
    const b = listener();
    manager.acquire(WS, { onEvent: () => { throw new Error("boom"); }, onSubscribed: () => {} });
    manager.acquire(WS, b.l);
    await tick();
    channels[0].emit("run_changed", { run_id: "r" });
    assert.equal(b.events.length, 1);
  });

  test("malformed payloads are ignored", async () => {
    const { channels, manager } = setup();
    const a = listener();
    manager.acquire(WS, a.l);
    await tick();
    channels[0].emit("run_changed", null);
    channels[0].emit("run_changed", "x");
    assert.equal(a.events.length, 0);
  });
});

describe("[builder-ui] realtime invalidation", () => {
  test("a run change refreshes the runs list, that run's detail and the ledgers", () => {
    const keys = runsEventKeys("run_changed", WS, { run_id: "r1" });
    assert.deepEqual(keys, [qk.runsAll(WS), qk.run("r1"), qk.eventsAll(WS), qk.jobsAll(WS)]);
  });

  test("a run change without an id still refreshes every run detail", () => {
    assert.deepEqual(runsEventKeys("run_changed", WS, {}), [qk.runsAll(WS), qk.runDetails(), qk.eventsAll(WS), qk.jobsAll(WS)]);
  });

  test("a job change refreshes the jobs ledger and the run details that list jobs", () => {
    assert.deepEqual(runsEventKeys("job_changed", WS, { job_id: "j1" }), [qk.jobsAll(WS), qk.runDetails()]);
  });

  test("(re)subscribing refreshes everything", () => {
    assert.deepEqual(runsEventKeys("resubscribed", WS, {}), [qk.runsAll(WS), qk.runDetails(), qk.eventsAll(WS), qk.jobsAll(WS)]);
  });
});

describe("[builder-ui] socket.io transport adapter", () => {
  function fakeRealtime() {
    const subs: { topic: string; event: string; handler: (p: unknown) => void; onStatus?: (s: "connecting" | "live" | "offline") => void; off: number }[] = [];
    return {
      subs,
      rt: {
        subscribe(topic: string, event: string, handler: (p: unknown) => void, _r?: () => void, opts?: { onStatus?: (s: "connecting" | "live" | "offline") => void }) {
          const sub = { topic, event, handler, onStatus: opts?.onStatus, off: 0 };
          subs.push(sub);
          return () => void sub.off++;
        },
      },
    };
  }

  test("createRunsChannels over the adapter joins the topic once per event, delivers events, and refetches on every join", async () => {
    const { subs, rt } = fakeRealtime();
    const manager = createRunsChannels(createSocketClient(rt), { schedule: () => () => undefined });
    const l = listener();
    manager.acquire(WS, l.l);
    await tick();
    assert.deepEqual(subs.map((s) => [s.topic, s.event]), [[`ws:${WS}:runs`, "run_changed"], [`ws:${WS}:runs`, "job_changed"]]);
    subs[0].onStatus?.("live");
    subs[0].onStatus?.("offline");
    subs[0].onStatus?.("live");
    assert.deepEqual(l.log, ["status:connecting", "status:live", "subscribed", "status:offline", "status:live", "subscribed"]);
    subs[1].handler({ job_id: "j1", lsn: "0/1" });
    assert.deepEqual(l.events, [{ event: "job_changed", payload: { job_id: "j1", lsn: "0/1" } }]);
  });

  test("the last release leaves every topic subscription", async () => {
    const { subs, rt } = fakeRealtime();
    const timers: (() => void)[] = [];
    const manager = createRunsChannels(createSocketClient(rt), { schedule: (fn) => (timers.push(fn), () => undefined) });
    const release = manager.acquire(WS, listener().l);
    await tick();
    release();
    timers.forEach((fn) => fn());
    assert.deepEqual(subs.map((s) => s.off), [1, 1]);
  });
});
