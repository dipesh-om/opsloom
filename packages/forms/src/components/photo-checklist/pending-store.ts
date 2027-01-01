/**
 * Photos picked on this device that are not saved on the row yet, kept so a reload, a crash or a dead connection does
 * not lose them. The photo bytes live in IndexedDB on this browser only. An entry stays until the checklist holding its
 * photo has been saved (an uploaded entry carries the uploaded `ref`, so a reload puts the photo back in the draft
 * instead of uploading it twice), or the photo is removed or discarded; anything older than `PENDING_MAX_AGE_MS` is
 * pruned; everything of another user is purged when the app opens (the same user's photos of another workspace stay: they open that workspace again), and all of it at sign-out. Scope =
 * user + workspace + table + row + column, so another user of the same browser never sees (or uploads) someone else's photos.
 */

export type PendingEntry = {
  uid: string;
  userId: string;
  workspaceId: string;
  /** `pendingScope(...)` */
  scope: string;
  /** Set once the photo is uploaded (it is then waiting for the checklist to be saved). */
  ref?: { path: string; name: string; size: number; mime: string };
  /** The shot the photo belongs to. */
  key: string;
  file: Blob;
  name: string;
  type: string;
  savedAt: number;
};

export type PendingStore = {
  put(entry: PendingEntry): Promise<void>;
  /** The scope's entries, oldest first. */
  list(scope: string): Promise<PendingEntry[]>;
  /** Records that the entry's photo is uploaded; it then waits for the checklist to be saved. No-op for an unknown uid. */
  markUploaded(uid: string, ref: NonNullable<PendingEntry["ref"]>): Promise<void>;
  remove(uid: string): Promise<void>;
  /** Drops every entry of a scope (Discard). */
  removeScope(scope: string): Promise<void>;
  /** Drops everything (sign-out). */
  clear(): Promise<void>;
  /** Drops every entry of any other user (app start, user switch). The same user's entries of other workspaces stay. */
  purgeOtherUsers(userId: string): Promise<void>;
  /** Drops entries saved more than `maxAgeMs` before `now`. */
  prune(maxAgeMs: number, now?: number): Promise<void>;
};

export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function pendingScope(userId: string, workspaceId: string, tableId: string, rowId: string, columnId: string): string {
  return `${userId}:${workspaceId}:${tableId}:${rowId}:${columnId}`;
}

/**
 * Runs every operation of the inner store one after the other, in the order issued, so a remove or Discard can never be
 * overtaken by an earlier put that is still in flight (which would bring the entry back).
 */
export function serialPendingStore(inner: PendingStore): PendingStore {
  let tail: Promise<unknown> = Promise.resolve();
  const run = <T>(f: () => Promise<T>): Promise<T> => {
    const next = tail.then(f, f);
    tail = next.catch(() => undefined);
    return next;
  };
  return {
    put: (e) => run(() => inner.put(e)),
    list: (scope) => run(() => inner.list(scope)),
    markUploaded: (uid, ref) => run(() => inner.markUploaded(uid, ref)),
    remove: (uid) => run(() => inner.remove(uid)),
    removeScope: (scope) => run(() => inner.removeScope(scope)),
    clear: () => run(() => inner.clear()),
    purgeOtherUsers: (u) => run(() => inner.purgeOtherUsers(u)),
    prune: (age, now) => run(() => inner.prune(age, now)),
  };
}

export function memoryPendingStore(): PendingStore {
  const all = new Map<string, PendingEntry>();
  return {
    async put(e) {
      all.set(e.uid, e);
    },
    async list(scope) {
      return [...all.values()].filter((e) => e.scope === scope).sort((a, b) => a.savedAt - b.savedAt);
    },
    async markUploaded(uid, ref) {
      const e = all.get(uid);
      if (e) all.set(uid, { ...e, ref });
    },
    async remove(uid) {
      all.delete(uid);
    },
    async removeScope(scope) {
      for (const [uid, e] of all) if (e.scope === scope) all.delete(uid);
    },
    async clear() {
      all.clear();
    },
    async purgeOtherUsers(userId) {
      for (const [uid, e] of all) if (e.userId !== userId) all.delete(uid);
    },
    async prune(maxAgeMs, now = Date.now()) {
      for (const [uid, e] of all) if (now - e.savedAt > maxAgeMs) all.delete(uid);
    },
  };
}

const DB = "wb-ops-pending-photos";
const STORE = "photos";
const DB_VERSION = 1; // bump with an onupgradeneeded step when the entry shape changes; unknown entries are dropped on restore

const done = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB failed"));
  });

/** The IndexedDB store, or null where the browser has none (or blocks it, e.g. some private modes). */
export function idbPendingStore(): PendingStore | null {
  try {
    if (typeof indexedDB === "undefined") return null;
  } catch {
    return null;
  }
  let opened: Promise<IDBDatabase> | undefined;
  const db = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB, DB_VERSION);
      req.onupgradeneeded = () => {
        const s = req.result.createObjectStore(STORE, { keyPath: "uid" });
        s.createIndex("scope", "scope");
      };
      req.onsuccess = () => {
        const d = req.result;
        // another tab upgrades or the browser drops the connection: open again next time
        d.onversionchange = () => {
          d.close();
          opened = undefined;
        };
        d.onclose = () => {
          opened = undefined;
        };
        resolve(d);
      };
      req.onerror = () => reject(req.error ?? new Error("IndexedDB failed"));
    }).catch((e) => {
      opened = undefined; // a failed open is not remembered
      throw e;
    }));
  const tx = async (mode: IDBTransactionMode) => (await db()).transaction(STORE, mode).objectStore(STORE);
  const sweep = async (drop: (e: PendingEntry) => boolean) => {
    const store = await tx("readwrite");
    const rows = (await done(store.getAll())) as PendingEntry[];
    for (const e of rows) if (drop(e)) store.delete(e.uid);
  };
  return {
    async put(e) {
      await done((await tx("readwrite")).put(e));
    },
    async list(scope) {
      const rows = await done((await tx("readonly")).index("scope").getAll(scope));
      return (rows as PendingEntry[]).sort((a, b) => a.savedAt - b.savedAt);
    },
    async markUploaded(uid, ref) {
      const store = await tx("readwrite");
      const e = (await done(store.get(uid))) as PendingEntry | undefined;
      if (e) store.put({ ...e, ref });
    },
    async remove(uid) {
      await done((await tx("readwrite")).delete(uid));
    },
    removeScope: (scope) => sweep((e) => e.scope === scope),
    async clear() {
      await done((await tx("readwrite")).clear());
    },
    purgeOtherUsers: (userId) => sweep((e) => e.userId !== userId),
    prune: (maxAgeMs, now = Date.now()) => sweep((e) => now - e.savedAt > maxAgeMs),
  };
}
