"use client";

import * as React from "react";
import { formatDateTime, relativeTime } from "@wb/core/format";

// One shared minute tick for every relative time on the page, so labels refresh without one timer per row.
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  if (listeners.size === 0) now = Date.now();
  listeners.add(cb);
  timer ??= setInterval(() => {
    now = Date.now();
    listeners.forEach((l) => l());
  }, 60_000);
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
};
// Idle (nothing subscribed yet): a minute-quantized clock, stable within the minute, so a first render is never stale.
const snapshot = () => (timer ? now : Math.floor(Date.now() / 60_000) * 60_000);

/** A relative time ("3h ago", "just now" under 45 s) as a `<time>` with the absolute time on hover/long-press, refreshed every minute. */
export function RelativeTime({ iso, className }: { iso: string; className?: string }) {
  const tick = React.useSyncExternalStore(subscribe, snapshot, snapshot);
  return (
    <time dateTime={iso} title={formatDateTime(iso)} className={className}>
      {relativeTime(iso, tick)}
    </time>
  );
}
