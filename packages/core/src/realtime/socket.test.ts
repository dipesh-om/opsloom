import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { configureRealtime, createRealtime, decodeJwtExp, getRealtime, resetRealtime, type SocketLike, type SocketOptions } from "./socket.ts";
import { realtimeTopics } from "@wb/types";

const WS = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a00";

class FakeSocket implements SocketLike {
  connected = false;
  active = true;
  handlers = new Map<string, ((...a: any[]) => void)[]>();
  emitted: { event: string; body: any; ack?: (r: any) => void; fail?: () => void }[] = [];
  connectCalls = 0;
  disconnectCalls = 0;
  url: string;
  opts: SocketOptions;
  constructor(url: string, opts: SocketOptions) {
    this.url = url;
    this.opts = opts;
  }
  on(event: string, fn: (...a: any[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
  }
  emit(event: string, body?: any, ack?: (r: any) => void) {
    this.emitted.push({ event, body, ack });
  }
  timeouts: number[] = [];
  /** Acked emits through `timeout()` call back (err, ack); `timeoutAck` simulates the timeout. */
  timeout(ms: number) {
    this.timeouts.push(ms);
    return {
      emit: (event: string, body: any, cb: (err: unknown, r?: any) => void) => {
        const m: (typeof this.emitted)[number] = { event, body, ack: (r) => cb(null, r), fail: () => cb(new Error("timeout")) };
        this.emitted.push(m);
      },
    };
  }
  failSub(topic: string) {
    const m = this.emitted.find((x) => x.event === "subscribe" && x.body.topic === topic && x.ack);
    assert.ok(m?.fail);
    m.ack = undefined;
    m.fail();
  }
  connect() {
    this.connectCalls++;
  }
  disconnect() {
    this.disconnectCalls++;
    this.connected = false;
  }
  fire(event: string, ...args: any[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
  up() {
    this.connected = true;
    this.fire("connect");
  }
  down(reason = "transport close") {
    this.connected = false;
    this.fire("disconnect", reason);
  }
  sent(event: string) {
    return this.emitted.filter((m) => m.event === event);
  }
  /** Answers the oldest unanswered subscribe for `topic`. */
  ackSub(topic: string, res: any = { ok: true }) {
    const m = this.emitted.find((x) => x.event === "subscribe" && x.body.topic === topic && x.ack);
    assert.ok(m, `no pending subscribe for ${topic}`);
    const a = m.ack!;
    m.ack = undefined;
    a(res);
  }
}

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;

function setup(getAccessToken: () => Promise<string | null> = async () => jwt(2000)) {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; id: number; live: boolean }[] = [];
  let clock = 1_000_000;
  const rt = createRealtime(() => ({ url: "http://api", getAccessToken }), {
    io: (url, opts) => {
      const s = new FakeSocket(url, opts);
      sockets.push(s);
      return s;
    },
    setTimeout: (fn, ms) => {
      const t = { fn, ms, id: timers.length, live: true };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (h) => {
      const t = timers[h as number];
      if (t) t.live = false;
    },
    now: () => clock,
    focusTarget: null,
  });
  const live = () => timers.filter((t) => t.live);
  const fire = (t: { fn: () => void; live: boolean }) => {
    t.live = false;
    t.fn();
  };
  return { rt, sockets, timers, live, fire, setClock: (n: number) => (clock = n) };
}
const tick = () => new Promise<void>((r) => setImmediate(r));
const TOPIC = realtimeTopics.runs(WS);

afterEach(() => resetRealtime());

describe("[platform] socket", () => {
  test("flag off / unconfigured: configureRealtime and getRealtime create no socket", () => {
    let made = 0;
    configureRealtime({ url: "http://api", getAccessToken: async () => null });
    getRealtime();
    assert.equal(made, 0);
    assert.equal(getRealtime().socket, null);
  });

  test("the socket is created lazily with path, websocket-only and a token auth callback", async () => {
    const f = setup();
    assert.equal(f.sockets.length, 0);
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    assert.equal(f.sockets.length, 1);
    const s = f.sockets[0];
    assert.equal(s.url, "http://api");
    assert.equal(s.opts.path, "/v1/realtime");
    assert.deepEqual(s.opts.transports, ["websocket"]);
    const got = await new Promise<{ token: string }>((r) => s.opts.auth(r));
    assert.equal(got.token, jwt(2000));
    assert.equal(s.sent("subscribe").length, 0, "nothing is emitted before connect");
  });

  test("ref counting: one subscribe per topic, unsubscribe when the last leaves", () => {
    const f = setup();
    const a = f.rt.subscribe(TOPIC, "run_changed", () => {});
    const b = f.rt.subscribe(TOPIC, "job_changed", () => {});
    const s = f.sockets[0];
    s.up();
    assert.equal(s.sent("subscribe").length, 1);
    s.ackSub(TOPIC);
    a();
    a();
    assert.equal(s.sent("unsubscribe").length, 0);
    b();
    assert.deepEqual(s.sent("unsubscribe").map((m) => m.body), [{ topic: TOPIC }]);
  });

  test("events reach the handlers of the matching event only", () => {
    const f = setup();
    const got: unknown[] = [];
    const other: unknown[] = [];
    f.rt.subscribe(TOPIC, "run_changed", (p) => got.push(p));
    f.rt.subscribe(TOPIC, "job_changed", (p) => other.push(p));
    const s = f.sockets[0];
    s.up();
    s.ackSub(TOPIC);
    s.fire("run_changed", { run_id: "r1" });
    assert.deepEqual(got, [{ run_id: "r1" }]);
    assert.deepEqual(other, []);
  });

  test("an event with a topic reaches only that topic's handlers; one without a topic reaches all of the event name", () => {
    const f = setup();
    const T2 = realtimeTopics.runs("0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a99");
    const a: unknown[] = [];
    const b: unknown[] = [];
    f.rt.subscribe(TOPIC, "run_changed", (p) => a.push(p));
    f.rt.subscribe(T2, "run_changed", (p) => b.push(p));
    const s = f.sockets[0];
    s.up();
    s.fire("run_changed", { run_id: "1", topic: TOPIC });
    s.fire("run_changed", { run_id: "2", topic: T2 });
    s.fire("run_changed", { run_id: "3" });
    assert.deepEqual(a.map((p: any) => p.run_id), ["1", "3"]);
    assert.deepEqual(b.map((p: any) => p.run_id), ["2", "3"]);
  });

  test("the first connect does not resync; a reconnect resubscribes every topic and then resyncs", () => {
    const f = setup();
    const log: string[] = [];
    const T2 = realtimeTopics.table(WS, "t1");
    f.rt.subscribe(TOPIC, "run_changed", () => {}, () => log.push("runs"));
    f.rt.subscribe(T2, "row_changed", () => {}, () => log.push("table"));
    const s = f.sockets[0];
    s.up();
    s.ackSub(TOPIC);
    s.ackSub(T2);
    assert.deepEqual(log, []);
    s.down();
    s.up();
    assert.deepEqual(s.sent("subscribe").map((m) => m.body.topic), [TOPIC, T2, TOPIC, T2]);
    assert.deepEqual(log, [], "resync waits for the ack");
    s.ackSub(TOPIC);
    assert.deepEqual(log, ["runs"]);
    s.ackSub(T2);
    assert.deepEqual(log, ["runs", "table"]);
  });

  test("status follows the join and the drop", () => {
    const f = setup();
    const st: string[] = [];
    f.rt.subscribe(TOPIC, "run_changed", () => {}, undefined, { onStatus: (x) => st.push(x) });
    const s = f.sockets[0];
    s.up();
    s.ackSub(TOPIC);
    s.down();
    assert.deepEqual(st, ["connecting", "live", "offline"]);
  });

  test("an ack failure marks the topic failed; a new subscriber retries and then resyncs", () => {
    const f = setup();
    const log: string[] = [];
    f.rt.subscribe(TOPIC, "run_changed", () => {}, () => log.push("a"));
    const s = f.sockets[0];
    s.up();
    s.ackSub(TOPIC, { ok: false, code: "forbidden" });
    assert.equal(s.sent("subscribe").length, 1, "no automatic retry");
    f.rt.subscribe(TOPIC, "run_changed", () => {}, () => log.push("b"));
    assert.equal(s.sent("subscribe").length, 2);
    s.ackSub(TOPIC);
    assert.deepEqual(log, ["a", "b"]);
  });

  test("focus retries a failed topic", () => {
    let focus: () => void = () => {};
    const sockets: FakeSocket[] = [];
    const rt = createRealtime(() => ({ url: "u", getAccessToken: async () => null }), {
      io: (u, o) => {
        const fs = new FakeSocket(u, o);
        sockets.push(fs);
        return fs;
      },
      focusTarget: { addEventListener: (_t, fn) => (focus = fn), removeEventListener() {} },
    });
    const resyncs: number[] = [];
    rt.subscribe(TOPIC, "run_changed", () => {}, () => resyncs.push(1));
    sockets[0].up();
    sockets[0].ackSub(TOPIC, { ok: false, code: "rate_limited" });
    focus();
    assert.equal(sockets[0].sent("subscribe").length, 2);
    assert.equal(resyncs.length, 0, "the join's ack resyncs, not the focus");
    sockets[0].ackSub(TOPIC);
    assert.equal(resyncs.length, 1, "events may have been missed while it was down, resynced once");
  });

  test("rate_limited retries with back-off; forbidden does not; a join clears the timer", () => {
    const f = setup();
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    s.up();
    assert.deepEqual(s.timeouts, [10_000]);
    s.ackSub(TOPIC, { ok: false, code: "rate_limited" });
    assert.equal(f.live()[0].ms, 1000);
    f.fire(f.live()[0]);
    assert.equal(s.sent("subscribe").length, 2);
    s.ackSub(TOPIC, { ok: false, code: "limit_exceeded" });
    assert.equal(f.live()[0].ms, 2000);
    f.fire(f.live()[0]);
    s.ackSub(TOPIC);
    assert.equal(f.live().length, 0);

    const g = setup();
    g.rt.subscribe(TOPIC, "run_changed", () => {});
    g.sockets[0].up();
    g.sockets[0].ackSub(TOPIC, { ok: false, code: "forbidden" });
    assert.equal(g.live().length, 0);
  });

  test("an ack timeout marks the topic failed and retries with back-off; unsubscribe cancels the retry", () => {
    const f = setup();
    const off = f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    s.up();
    s.failSub(TOPIC);
    assert.equal(f.live()[0].ms, 1000);
    off();
    assert.equal(f.live().length, 0);
  });

  test("a revoked topic is not retried on a timer", () => {
    const f = setup();
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    s.up();
    s.ackSub(TOPIC);
    s.fire("subscription_revoked", { topic: TOPIC });
    assert.equal(f.live().length, 0);
  });

  test("a refresh whose token fetch finishes after a drop emits nothing", async () => {
    let release: (t: string) => void = () => {};
    let calls = 0;
    const f = setup(() => (calls++ === 0 ? Promise.resolve(jwt(2000)) : new Promise<string | null>((r) => (release = r))));
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    await new Promise((r) => s.opts.auth(r));
    s.up();
    f.fire(f.live()[0]);
    s.connected = false;
    release(jwt(5000));
    await tick();
    assert.equal(s.sent("auth:refresh").length, 0);
  });

  test("subscription_revoked drops the topic until the next retry and does not unsubscribe on the wire", () => {
    const f = setup();
    const st: string[] = [];
    const off = f.rt.subscribe(TOPIC, "run_changed", () => {}, undefined, { onStatus: (x) => st.push(x) });
    const s = f.sockets[0];
    s.up();
    s.ackSub(TOPIC);
    s.fire("subscription_revoked", { topic: TOPIC });
    assert.deepEqual(st, ["connecting", "live", "offline"]);
    assert.equal(s.sent("subscribe").length, 1);
    f.rt.subscribe(TOPIC, "job_changed", () => {});
    assert.equal(s.sent("subscribe").length, 2);
    off();
  });

  test("connect_error unauthenticated backs off, then reconnects (the auth callback fetches a fresh token)", () => {
    const f = setup();
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    s.active = false;
    s.fire("connect_error", new Error("unauthenticated"));
    const [t1] = f.live();
    assert.equal(t1.ms, 1000);
    f.fire(t1);
    assert.equal(s.connectCalls, 1);
    s.fire("connect_error", new Error("unauthenticated"));
    assert.equal(f.live()[0].ms, 2000);
  });

  test("a server-side disconnect (token_expired) reconnects; a transport drop is left to socket.io", () => {
    const f = setup();
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    s.up();
    s.down("transport close");
    assert.equal(f.live().filter((t) => t.ms >= 1000 && t.ms <= 30000).length, 0);
    s.up();
    s.down("io server disconnect");
    const t = f.live().find((x) => x.ms === 1000);
    assert.ok(t);
    f.fire(t);
    assert.equal(s.connectCalls, 1);
  });

  test("auth:refresh is sent 60 s before exp and rescheduled from the new token", async () => {
    let token = jwt(2000);
    const f = setup(async () => token);
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    await new Promise((r) => s.opts.auth(r)); // handshake records exp = 2000
    s.up();
    const [t] = f.live();
    assert.equal(t.ms, 2000 * 1000 - 60_000 - 1_000_000);
    token = jwt(5000);
    f.fire(t);
    await tick();
    const refresh = s.sent("auth:refresh");
    assert.equal(refresh.length, 1);
    assert.equal(refresh[0].body.token, token);
    refresh[0].ack!({ ok: true });
    assert.equal(f.live()[0].ms, 5000 * 1000 - 60_000 - 1_000_000);
  });

  test("a refresh with no token (signed out) disconnects and stays down until a new subscriber", async () => {
    let token: string | null = jwt(2000);
    const f = setup(async () => token);
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    await new Promise((r) => s.opts.auth(r));
    s.up();
    token = null;
    f.fire(f.live()[0]);
    await tick();
    assert.equal(s.disconnectCalls, 1);
    assert.equal(s.sent("auth:refresh").length, 0);
    s.active = false;
    s.down("io client disconnect");
    assert.equal(f.live().length, 0, "no reconnect or refresh timer while signed out");
    f.rt.subscribe(realtimeTopics.inflow(WS), "inflow_run_changed", () => {});
    assert.equal(s.connectCalls, 1);
  });

  test("a far-off token exp does not overflow the timer delay", async () => {
    const f = setup(async () => jwt(2_000_000_000));
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    await new Promise((r) => s.opts.auth(r));
    s.up();
    assert.equal(f.live()[0].ms, 2 ** 31 - 1);
  });

  test("a refused auth:refresh reconnects", async () => {
    const f = setup();
    f.rt.subscribe(TOPIC, "run_changed", () => {});
    const s = f.sockets[0];
    await new Promise((r) => s.opts.auth(r));
    s.up();
    f.fire(f.live()[0]);
    await tick();
    s.sent("auth:refresh")[0].ack!({ ok: false, code: "unauthenticated" });
    assert.equal(s.disconnectCalls, 1);
    assert.equal(f.live().filter((t) => t.ms === 1000).length, 1);
  });

  test("decodeJwtExp reads exp and tolerates junk", () => {
    assert.equal(decodeJwtExp(jwt(123)), 123);
    assert.equal(decodeJwtExp("nope"), null);
    assert.equal(decodeJwtExp("a.!!!.c"), null);
  });
});
