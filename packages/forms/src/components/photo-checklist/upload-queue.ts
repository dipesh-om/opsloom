/** Photo upload queue: bounded concurrency, retry, remove, an online gate. Pure TS, no React; persistence is a hook (see pending-store.ts). */

const MAX_RETRY_AFTER_MS = 10_000;
const DEFAULT_RETRY_AFTER_MS = 1_000;

/**
 * An upload the server refused with 429 BEFORE its handler ran (a rate limit), so running it again is safe. The queue waits
 * `retryAfterMs` (kept between 0 and 10 s) and runs the upload once more; a second one is a failure like any other.
 */
export class RetryAfterError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number, message = "The upload failed.") {
    super(message);
    this.name = "RetryAfterError";
    this.retryAfterMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(0, retryAfterMs));
  }
  /** From the server's `retryAfterSeconds`; 1 s when it sent none. */
  static fromSeconds(seconds: unknown, message?: string): RetryAfterError {
    return new RetryAfterError(typeof seconds === "number" && Number.isFinite(seconds) ? Math.round(seconds * 1000) : DEFAULT_RETRY_AFTER_MS, message);
  }
}

export type QueueState = "queued" | "uploading" | "failed" | "done";

export type QueueItem<R> = {
  id: number;
  /** Stable across reloads: the key of the persisted copy of the file. */
  uid: string;
  /** Caller's grouping key, e.g. the shot id the photo belongs to. */
  key: string;
  file: File;
  state: QueueState;
  error?: string;
  result?: R;
};

export type UploadQueue<R> = {
  /** Returns the item's id; a `uid` that is already queued is not added twice (its id is returned). */
  add(key: string, file: File, uid?: string): number;
  retry(id: number): void;
  /** Requeues every failed item. */
  retryAll(): void;
  /** Re-checks the gate and starts what can start (call when the connection returns). */
  kick(): void;
  remove(id: number): void;
  /** Stable snapshot: the same array until something changes. */
  items(): readonly QueueItem<R>[];
  /** Items not yet settled (queued or uploading). Failed items need user action and are not counted. */
  pending(): number;
  subscribe(fn: () => void): () => void;
};

export function createUploadQueue<R>(opts: {
  concurrency?: number;
  /** false = offline: nothing starts, and an upload that fails meanwhile waits instead of failing. */
  gate?: () => boolean;
  upload: (file: File, key: string, signal: AbortSignal) => Promise<R>;
  /** Called once per upload that finished while its item was still in the queue; never for a removed (cancelled / discarded) one. */
  onDone?: (item: QueueItem<R>, result: R) => void;
  /** Called once for every item that leaves the queue (removed, discarded, or removed after it finished). */
  onRemoved?: (item: QueueItem<R>) => void;
}): UploadQueue<R> {
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  let list: QueueItem<R>[] = [];
  let nextId = 1;
  const subs = new Set<() => void>();
  const aborts = new Map<number, AbortController>();
  /** Items that waited out one Retry-After already: a second one fails (a manual retry starts over). */
  const waited = new Set<number>();
  /** Items holding for their Retry-After: queued as far as the screen goes ("Waiting…"), but not started by the pump. */
  const held = new Map<number, ReturnType<typeof setTimeout>>();

  const commit = (next: QueueItem<R>[]) => {
    list = next;
    for (const fn of [...subs]) fn();
  };
  const patch = (id: number, p: Partial<QueueItem<R>>) =>
    commit(list.map((i) => (i.id === id ? { ...i, ...p } : i)));

  const open = () => opts.gate?.() ?? true;
  const pump = () => {
    if (!open()) return;
    let running = list.filter((i) => i.state === "uploading").length;
    for (const item of list) {
      if (running >= concurrency) break;
      if (item.state !== "queued" || held.has(item.id)) continue;
      running++;
      start(item);
    }
  };

  const start = (item: QueueItem<R>) => {
    patch(item.id, { state: "uploading", error: undefined });
    const ctl = new AbortController();
    aborts.set(item.id, ctl);
    const live = () => list.some((i) => i.id === item.id) && !ctl.signal.aborted;
    opts.upload(item.file, item.key, ctl.signal).then(
      (result) => {
        aborts.delete(item.id);
        waited.delete(item.id);
        // A removed item must never come back, nor reach the caller.
        if (!live()) return;
        patch(item.id, { state: "done", result });
        opts.onDone?.(list.find((i) => i.id === item.id)!, result);
        pump();
      },
      (e: unknown) => {
        aborts.delete(item.id);
        if (!live()) return;
        // the connection is gone: wait for it instead of reporting a failure the user would have to retry by hand
        if (!open()) {
          patch(item.id, { state: "queued", error: undefined });
          return;
        }
        if (e instanceof RetryAfterError && !waited.has(item.id)) {
          waited.add(item.id);
          held.set(
            item.id,
            setTimeout(() => {
              held.delete(item.id);
              pump();
            }, e.retryAfterMs),
          );
          patch(item.id, { state: "queued", error: undefined });
          pump();
          return;
        }
        waited.delete(item.id);
        patch(item.id, { state: "failed", error: e instanceof Error ? e.message : "The upload failed." });
        pump();
      },
    );
  };

  return {
    add(key, file, uid) {
      const known = uid ? list.find((i) => i.uid === uid) : undefined;
      if (known) return known.id;
      const id = nextId++;
      commit([...list, { id, uid: uid ?? crypto.randomUUID(), key, file, state: "queued" }]);
      pump();
      return id;
    },
    retry(id) {
      const it = list.find((i) => i.id === id);
      if (!it || it.state !== "failed") return;
      patch(id, { state: "queued", error: undefined });
      pump();
    },
    retryAll() {
      if (!list.some((i) => i.state === "failed")) return;
      commit(list.map((i) => (i.state === "failed" ? { ...i, state: "queued" as const, error: undefined } : i)));
      pump();
    },
    kick: pump,
    remove(id) {
      const gone = list.find((i) => i.id === id);
      if (!gone) return;
      aborts.get(id)?.abort();
      aborts.delete(id);
      clearTimeout(held.get(id));
      held.delete(id);
      waited.delete(id);
      commit(list.filter((i) => i.id !== id));
      opts.onRemoved?.(gone);
      pump();
    },
    items: () => list,
    pending: () => list.filter((i) => i.state === "queued" || i.state === "uploading").length,
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
  };
}
