// Serialised, last-write-wins saving for inspector fields. Edits arrive faster than the server answers; two saves
// in flight could land out of order and let an older edit overwrite a newer one. So at most one save runs, and
// while it runs only the newest waiting value is kept (older waiting values are skipped, they are already stale).
// The channel also keeps what the UI needs: a status that follows the newest edit only, the value not yet confirmed
// (a remounted inspector starts from it, not from a stale refetch) and the last value the server confirmed.

export type SaveStatus = "idle" | "saving" | "saved" | "error";
export type SaveSnapshot = { status: SaveStatus; error: unknown };

export type SaveChannel<T> = {
  /**
   * Queue `value` (after `delayMs` of quiet); it replaces any value still waiting. `basis`: the server copy (the
   * object, by identity) the value was built from, for `newest`.
   */
  push: (value: T, basis?: unknown) => void;
  /**
   * What an edit should build on: the value not yet confirmed, else the last confirmed one while `server` is still the
   * very object that save was built from (the refetch has not reached this render yet), else `server`. Without it an
   * edit made just after a save lands, before the refetched graph re-renders, builds on the old server copy and its
   * whole-value save drops the edit before it.
   */
  newest: (server: T) => T;
  /** Start the waiting value now instead of after the delay. */
  flush: () => void;
  /** Drop the waiting value (not the one in flight), e.g. after a refusal made it pointless. */
  discard: () => void;
  /** The newest value the server has not confirmed: waiting, or in flight. */
  pendingValue: () => T | undefined;
  /** The newest value the server confirmed. */
  lastSaved: () => T | undefined;
  /** Stable between changes, for `useSyncExternalStore`. */
  snapshot: () => SaveSnapshot;
  subscribe: (listener: () => void) => () => void;
  /** Swap the callbacks (the latest render's closures) without replacing the channel. */
  setHandlers: (h: {
    save?: (value: T) => Promise<void>;
    onError?: (e: unknown) => void;
  }) => void;
  busy: () => boolean;
  /** Resolves when no save runs. */
  idle: () => Promise<void>;
};

export function createSaveChannel<T>(
  save: (value: T) => Promise<void>,
  opts: { delayMs?: number; onError?: (e: unknown) => void } = {},
): SaveChannel<T> {
  const { delayMs = 0 } = opts;
  let handlers = { save, onError: opts.onError };
  let running: Promise<void> | null = null;
  type Entry = { value: T; basis?: { of: unknown } };
  let waiting: Entry | null = null;
  let inflight: Entry | null = null;
  let saved: Entry | undefined;
  // Server copies known to predate a push or a pending value. The basis is the copy rendered at push time, but the
  // render can already hold a later one when a save lands (three quick edits), so a seen copy is not trusted either.
  let older = new WeakSet<object>();
  const markOlder = (x: unknown) => {
    if (typeof x === "object" && x !== null) older.add(x);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let snap: SaveSnapshot = { status: "idle", error: null };
  const listeners = new Set<() => void>();

  const set = (next: SaveSnapshot) => {
    if (next.status === snap.status && next.error === snap.error) return;
    snap = next;
    for (const l of listeners) l();
  };

  async function drain(): Promise<void> {
    while (waiting) {
      clearTimeout(timer);
      timer = undefined;
      inflight = waiting;
      waiting = null;
      let failure: { e: unknown } | null = null;
      try {
        await handlers.save(inflight.value);
        saved = inflight;
      } catch (e) {
        failure = { e };
        try {
          handlers.onError?.(e);
        } catch {
          // a failing error handler must not stall the queue
        }
        // forget the marks the failed save made, so the display falls back to the current server copy (only when nothing
        // newer is queued: its marks belong to that save). After onError: a handler that discards the queued value
        // (the access screens do) leaves nothing waiting, and its marks must go too.
        if (!waiting) {
          older = new WeakSet<object>();
          if (saved?.basis) markOlder(saved.basis.of);
        }
      }
      inflight = null;
      // Only the outcome of the newest edit is the status: while a newer value waits it is still "saving".
      if (!waiting)
        set(
          failure
            ? { status: "error", error: failure.e }
            : { status: "saved", error: null },
        );
    }
    running = null;
  }

  const kick = () => {
    timer = undefined;
    if (!running && waiting) running = drain();
  };

  return {
    push(value, ...basis: unknown[]) {
      waiting = basis.length ? { value, basis: { of: basis[0] } } : { value };
      if (basis.length) markOlder(basis[0]);
      set({ status: "saving", error: null });
      clearTimeout(timer);
      if (delayMs > 0) timer = setTimeout(kick, delayMs);
      else kick();
    },
    flush() {
      clearTimeout(timer);
      kick();
    },
    discard() {
      clearTimeout(timer);
      timer = undefined;
      waiting = null;
    },
    pendingValue: () => (waiting ?? inflight)?.value,
    newest(server) {
      const pending = waiting ?? inflight;
      if (pending) {
        if (pending.basis) markOlder(server);
        return pending.value;
      }
      // If the server normalises the stored value and it deep-equals the basis, structural sharing keeps the basis
      // identity, so this keeps showing the sent value until the server copy next changes.
      // Timing: a screen whose server copy is a new object per fetch (createCopyCache) relies on react-query telling
      // React about a refetch one tick AFTER the save's `invalidateQueries` resolved: a handler from the render before
      // it still holds the marked copy and gets the saved value, the render after it holds a fresh copy and gets the
      // server's. A listener that re-rendered synchronously inside the save would bring back the re-grant (access-flow.test.ts).
      return saved?.basis &&
        typeof server === "object" &&
        server !== null &&
        older.has(server)
        ? saved.value
        : server;
    },
    lastSaved: () => saved?.value,
    snapshot: () => snap,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    setHandlers(h) {
      handlers = {
        save: h.save ?? handlers.save,
        onError: h.onError ?? handlers.onError,
      };
    },
    busy: () => running !== null || waiting !== null,
    async idle() {
      while (running) await running;
    },
  };
}

/**
 * One channel per key (`access:<transitionId>`): every mount of the same field group shares its queue. Observers:
 * `peek` reads a channel without making it, `subscribe`/`version` (for `useSyncExternalStore`) change whenever any
 * channel's status changes or `bump` is called (used for flags such as "this tab holds an unsaved draft").
 */
export function createChannelRegistry() {
  const channels = new Map<string, unknown>();
  const listeners = new Set<() => void>();
  let version = 0;
  const bump = () => {
    version++;
    for (const l of listeners) l();
  };
  return {
    get<T>(key: string, make: () => SaveChannel<T>): SaveChannel<T> {
      let c = channels.get(key) as SaveChannel<T> | undefined;
      if (!c) {
        c = make();
        c.subscribe(bump);
        channels.set(key, c);
      }
      return c;
    },
    peek<T>(key: string): SaveChannel<T> | undefined {
      return channels.get(key) as SaveChannel<T> | undefined;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    version: () => version,
    bump,
  };
}
