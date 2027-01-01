// Collects keys for a window and flushes them once (a trailing throttle): a burst of realtime events becomes one round of
// refetches instead of one per event. Pure; the timer is injectable.
export function createCoalescer<K>(flush: (keys: K[]) => void, ms: number, schedule: (fn: () => void, ms: number) => () => void = defaultSchedule) {
  const pending = new Map<string, K>();
  let cancelTimer: (() => void) | null = null;
  return {
    add(keys: K[]) {
      for (const k of keys) pending.set(JSON.stringify(k), k);
      cancelTimer ??= schedule(() => {
        cancelTimer = null;
        const out = [...pending.values()];
        pending.clear();
        if (out.length > 0) flush(out);
      }, ms);
    },
    cancel() {
      cancelTimer?.();
      cancelTimer = null;
      pending.clear();
    },
  };
}

function defaultSchedule(fn: () => void, ms: number) {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
}
