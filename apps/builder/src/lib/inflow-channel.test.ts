import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { qk } from "./query-keys.ts";
import { createInflowChannels, inflowEventKeys } from "./inflow-channel.ts";
import type { ChannelLike, ClientLike } from "./runs-channel.ts";

const WS = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a00";
const tick = () => new Promise<void>((r) => setImmediate(r));

function fake() {
  const channels: { topic: string; opts: unknown; handlers: Map<string, (m: { payload: unknown }) => void>; status: ((s: string) => void) | null }[] = [];
  const client: ClientLike = {
    channel: (topic, opts) => {
      const c = { topic, opts, handlers: new Map<string, (m: { payload: unknown }) => void>(), status: null as ((s: string) => void) | null };
      channels.push(c);
      const ch: ChannelLike = {
        on(_t, f, cb) {
          c.handlers.set(f.event, cb);
          return ch;
        },
        subscribe(cb) {
          c.status = cb;
          return ch;
        },
      };
      return ch;
    },
    removeChannel: () => undefined,
    realtime: { setAuth: () => undefined },
  };
  return { channels, client };
}

describe("[builder-ui] inflow realtime channel", () => {
  test("one private channel on ws:<id>:inflow listening only for inflow_run_changed", async () => {
    const { channels, client } = fake();
    const m = createInflowChannels(client);
    m.acquire(WS, { onEvent: () => {}, onSubscribed: () => {} });
    m.acquire(WS, { onEvent: () => {}, onSubscribed: () => {} });
    await tick();
    assert.equal(channels.length, 1, "one channel per page, shared");
    assert.equal(channels[0]!.topic, `ws:${WS}:inflow`);
    assert.deepEqual(channels[0]!.opts, { config: { private: true } });
    assert.deepEqual([...channels[0]!.handlers.keys()], ["inflow_run_changed"]);
  });

  test("an event reaches the listener with its payload, and a (re)join asks for a refetch", async () => {
    const { channels, client } = fake();
    const m = createInflowChannels(client);
    const seen: unknown[] = [];
    let joins = 0;
    m.acquire(WS, { onEvent: (e) => void seen.push(e), onSubscribed: () => void joins++ });
    await tick();
    channels[0]!.handlers.get("inflow_run_changed")!({ payload: { run_id: "r1", lsn: "0/1" } });
    channels[0]!.status!("SUBSCRIBED");
    channels[0]!.status!("CHANNEL_ERROR");
    channels[0]!.status!("SUBSCRIBED");
    assert.deepEqual(seen, [{ event: "inflow_run_changed", payload: { run_id: "r1", lsn: "0/1" } }]);
    assert.equal(joins, 2);
  });

  test("a hostile workspace id is rejected and never becomes a topic", async () => {
    const { channels, client } = fake();
    const m = createInflowChannels(client);
    for (const bad of [`${WS}:table:x`, "a:b", "", "../x", `${WS}\n`]) assert.throws(() => m.acquire(bad, { onEvent: () => {}, onSubscribed: () => {} }), /workspace id/i, JSON.stringify(bad));
    await tick();
    assert.equal(channels.length, 0);
    m.acquire(WS, { onEvent: () => {}, onSubscribed: () => {} });
    await tick();
    assert.equal(channels[0]!.topic, `ws:${WS}:inflow`);
  });
});

describe("[builder-ui] inflow realtime invalidation", () => {
  test("a run change refreshes every sync's history and last-run badge, and that run's detail", () => {
    assert.deepEqual(inflowEventKeys("inflow_run_changed", { run_id: "r1" }), [qk.syncRunsAll(), qk.syncLastRunAll(), qk.inflowRun("r1")]);
  });
  test("without a run id every cached inflow run detail is refreshed", () => {
    assert.deepEqual(inflowEventKeys("inflow_run_changed", {}), [qk.syncRunsAll(), qk.syncLastRunAll(), qk.inflowRunDetails()]);
  });
  test("(re)subscribing refreshes everything", () => {
    assert.deepEqual(inflowEventKeys("resubscribed", {}), [qk.syncRunsAll(), qk.syncLastRunAll(), qk.inflowRunDetails()]);
  });
});
