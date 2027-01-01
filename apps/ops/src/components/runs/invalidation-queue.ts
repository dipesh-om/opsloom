/**
 * Coalesces realtime invalidations. Events that arrive within `delayMs` become one round, and a new round starts only after the
 * previous one settled: on a busy workspace `run_changed` comes faster than a list can load, and invalidating on every event
 * cancelled the list's fetch and started it again, so the page could stay on its skeleton. Nothing is dropped: keys that arrive
 * while a round runs go into the next one, which starts after it (so it reads after the change).
 */
export function createInvalidationQueue<K>(invalidate: (keys: K[]) => Promise<unknown>, delayMs: number, keyOf: (k: K) => string = (k) => JSON.stringify(k)) {
  const pending = new Map<string, K>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;

  const schedule = () => {
    if (!busy && timer === null && pending.size > 0) timer = setTimeout(flush, delayMs);
  };
  const flush = () => {
    timer = null;
    const keys = [...pending.values()];
    pending.clear();
    busy = true;
    void invalidate(keys)
      .catch(() => undefined)
      .finally(() => {
        busy = false;
        schedule();
      });
  };

  return {
    push(keys: readonly K[]) {
      for (const k of keys) pending.set(keyOf(k), k);
      schedule();
    },
    /** Drops what is waiting (unmount); a round already running finishes. The queue can be used again after. */
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending.clear();
    },
  };
}
