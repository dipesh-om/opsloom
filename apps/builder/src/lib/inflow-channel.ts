// The realtime side of the Inflow screens: `ws:<id>:inflow`, event `inflow_run_changed {run_id, lsn}` (02 §11 realtime). It is
// the same ref-counted manager as the runs channel (runs-channel.ts `createChannels`), so it keeps the same guarantees: one
// private channel per workspace shared by everything open, a grace period so a remount never rejoins, and a refetch on every
// (re)join. The topic is built from the trusted workspace id only.
import type { QueryKey } from "@tanstack/react-query";
import { realtimeTopics } from "@wb/types";
import { qk } from "./query-keys.ts";
import { createChannels, type ChannelsOptions, type ClientLike, type RunsPayload } from "./runs-channel.ts";

export type InflowEventName = "inflow_run_changed";

const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createInflowChannels(client: ClientLike, opts: ChannelsOptions = {}) {
  const inner = createChannels<InflowEventName>(client, { topic: realtimeTopics.inflow, events: ["inflow_run_changed"] }, opts);
  return {
    /** Only a UUID becomes part of a topic: anything else (a `:` would add a segment) is refused. */
    acquire(ws: string, listener: Parameters<typeof inner.acquire>[1]) {
      if (!WORKSPACE_ID.test(ws)) throw new Error("Invalid workspace id for a realtime topic");
      return inner.acquire(ws, listener);
    },
  };
}

/**
 * The query keys an Inflow event makes stale: every sync's history and last-run badge (the payload names a run, not a sync) and
 * that run's detail. GAP (02 §11): the payload names only `run_id`, not the sync, so history queries cannot be targeted or skipped
 * for runs not in the cache (a new run is not cached yet); the caller coalesces bursts (lib/coalesce.ts) instead. Realtime never writes into the cache; the queries refetch through `/v1`.
 */
export function inflowEventKeys(event: InflowEventName | "resubscribed", payload: RunsPayload): QueryKey[] {
  const detail = event === "inflow_run_changed" && payload.run_id ? qk.inflowRun(payload.run_id) : qk.inflowRunDetails();
  return [qk.syncRunsAll(), qk.syncLastRunAll(), detail];
}
