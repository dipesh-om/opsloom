"use client";

// Subscribes the open Inflow tab to `ws:<workspace_id>:inflow` and keeps its run queries fresh. ONE channel serves the page
// (lib/inflow-channel.ts, the runs channel's manager on another topic); this hook only registers a listener and removes it
// on unmount. Realtime never writes into the cache: an event raises the min-LSN (read-your-writes), then invalidates, and the
// queries refetch through `/v1`. Every (re)join invalidates too, so a gap never leaves stale data.
import * as React from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { getRealtime } from "@wb/core/realtime/socket";
import { createCoalescer } from "./coalesce";
import { createInflowChannels, inflowEventKeys } from "./inflow-channel";
import { usePlatform } from "./platform";
import { createSocketClient, type LiveStatus } from "./runs-channel";
import { useWorkspace } from "./workspace";

let channels: ReturnType<typeof createInflowChannels> | undefined;
function manager() {
  channels ??= createInflowChannels(createSocketClient(getRealtime()));
  return channels;
}

const THROTTLE_MS = 1000;

/** The connection state, for a "Live" indicator. Nothing is joined while `enabled` is false (the caller may not see runs). */
export function useInflowRealtime(enabled: boolean): LiveStatus {
  const { wsId } = useWorkspace();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [status, setStatus] = React.useState<LiveStatus>("connecting");

  React.useEffect(() => {
    if (!enabled) return;
    // A burst of events (a run reports every page) becomes one round of refetches per second.
    const coalescer = createCoalescer<QueryKey>((keys) => {
      for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
    }, THROTTLE_MS);
    const queue = (keys: QueryKey[]) => coalescer.add(keys);
    const release = manager().acquire(wsId, {
      onEvent: ({ event, payload }) => {
        if (typeof payload.lsn === "string") platform.raiseMinLsn(wsId, payload.lsn);
        queue(inflowEventKeys(event, payload));
      },
      onSubscribed: () => queue(inflowEventKeys("resubscribed", {})),
      onStatus: setStatus,
    });
    return () => {
      release();
      coalescer.cancel();
    };
  }, [enabled, wsId, platform, queryClient]);

  return enabled ? status : "offline";
}
