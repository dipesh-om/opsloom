"use client";

// Subscribes the open screen to `ws:<workspace_id>:runs` and keeps its queries fresh. ONE channel serves every screen
// (see runs-channel.ts); this hook only registers a listener and removes it on unmount. Realtime never writes into the
// cache: an event raises the min-LSN (read-your-writes), then invalidates, and the queries refetch through `/v1`.
import * as React from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { getRealtime } from "@wb/core/realtime/socket";
import { usePlatform } from "./platform";
import { createRunsChannels, createSocketClient, runsEventKeys, type LiveStatus } from "./runs-channel";
import { useWorkspace } from "./workspace";

let channels: ReturnType<typeof createRunsChannels> | undefined;
function manager() {
  channels ??= createRunsChannels(createSocketClient(getRealtime()));
  return channels;
}

const DEBOUNCE_MS = 250;

/** The connection state, for a "Live" indicator. */
export function useRunsRealtime(): LiveStatus {
  const { wsId } = useWorkspace();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [status, setStatus] = React.useState<LiveStatus>("connecting");

  React.useEffect(() => {
    const pending = new Map<string, QueryKey>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const keys = [...pending.values()];
      pending.clear();
      for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
    };
    const queue = (keys: QueryKey[]) => {
      for (const k of keys) pending.set(JSON.stringify(k), k);
      timer ??= setTimeout(flush, DEBOUNCE_MS);
    };
    const release = manager().acquire(wsId, {
      onEvent: ({ event, payload }) => {
        if (typeof payload.lsn === "string") platform.raiseMinLsn(wsId, payload.lsn);
        queue(runsEventKeys(event, wsId, payload));
      },
      onSubscribed: () => queue(runsEventKeys("resubscribed", wsId, {})),
      onStatus: setStatus,
    });
    return () => {
      release();
      if (timer) clearTimeout(timer);
    };
  }, [wsId, platform, queryClient]);

  return status;
}
