"use client";

import * as React from "react";
import { getRealtime } from "../realtime/socket";

/**
 * Subscribes to one event of a private Realtime broadcast topic (`user:<id>`, `ws:<ws>:table:<t>`, `ws:<ws>:runs`;
 * 02-interfaces §7). Payloads are ids only: the handler refetches through the platform client, it never writes the
 * payload into a cache. Pass `null` as the topic to stay unsubscribed (e.g. until an id is known). Subscribers to the same topic and event share one
 * subscription on the socket.io gateway (realtime/socket.ts: reference counted, resubscribed after a drop).
 *
 * `onResync` runs when the socket resubscribes after a drop: events
 * may have been missed meanwhile, so refetch what the events would have refreshed.
 */
export function useBroadcast<P = unknown>(topic: string | null, event: string, onEvent: (payload: P) => void, onResync?: () => void): void {
  const handler = React.useRef(onEvent);
  const resync = React.useRef(onResync);
  React.useEffect(() => {
    handler.current = onEvent;
    resync.current = onResync;
  });

  React.useEffect(() => {
    if (!topic) return;
    return getRealtime().subscribe(topic, event, (payload) => handler.current(payload as P), () => resync.current?.());
  }, [topic, event]);
}
