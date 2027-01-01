import { type Transaction, sql } from 'kysely';
import type { DB } from './schema.generated';

/**
 * A per-process cache of builder metadata (table definitions with columns/workflow bindings/calc reads, the resolved
 * access inputs of a table, the workspace schema name). Row operations used to re-read all of it on every call.
 *
 * Safety rules (fail closed; any doubt reads the database):
 *  - AUTHORITY: every metadata table carries a deferred trigger that replaces the workspace's `private.metadata_versions`
 *    row (a never-reused sequence value) in the committing transaction. A lookup first reads that version
 *    (`private.metadata_state`, one cheap statement) and an entry is valid only if it was filled at exactly that version.
 *    So a committed revoke/DDL/publish is seen by EVERY process on its next lookup; nothing depends on a notification.
 *    Entries are filled with the version read BEFORE the data, so a populate that straddles a commit is never newer than
 *    its version claims.
 *  - A transaction that has itself written metadata (its writes are uncommitted, so invisible to the version) reports
 *    `dirty` and neither reads nor fills the cache.
 *  - Every key starts with the workspace id, `get` re-verifies the entry's workspace (and a caller predicate on the value),
 *    and the workspace of a lookup is the one the TRANSACTION was opened for (`registerTx`), never a caller-supplied id;
 *    a transaction without one (platform, break-glass, user-only, no actor, replica) bypasses the cache.
 *  - `NOTIFY wb_metadata` (same trigger) only lets other processes drop entries early; until the listener is connected, and
 *    while it is down, the cache is bypassed (fail closed). A TTL (`METADATA_CACHE_TTL_MS`, 0 disables) bounds every entry.
 *  - Values are stored and returned as structured clones: no caller can mutate a shared entry.
 * Not covered (TTL only): TRUNCATE of a metadata table and writes under `session_replication_role = replica` fire no trigger.
 */

/** What a transaction wrapper tells the cache about a transaction (see `registerTx`). */
export interface TxCacheInfo {
  /** The workspace the transaction acts in; null/absent = never cache. */
  workspaceId: string | null;
  /** The role the transaction's statements run as. */
  role?: 'wb_app' | 'wb_ddl';
}

const TX_INFO = new WeakMap<object, TxCacheInfo>();

/** (DbService only) records which workspace a cacheable transaction acts in. Absent = bypass. */
export function registerTx(tx: object, info: TxCacheInfo): void {
  TX_INFO.set(tx, info);
}

/** The workspace `tx` was opened for, or null when it may not use the cache. */
export function txWorkspace(tx: object): string | null {
  return TX_INFO.get(tx)?.workspaceId ?? null;
}

export interface MetadataCacheOptions {
  /** Entry lifetime; 0 disables the cache. */
  ttlMs?: number;
  maxEntries?: number;
  /** Cap on the summed size of the stored values (serialized length); the oldest entries go first. */
  maxBytes?: number;
  /** Injected clock (tests). */
  now?: () => number;
  /** Default true: nothing is served or stored until `listenerUp()` (a process without a listener never caches). */
  listenerRequired?: boolean;
}

export interface CacheStats {
  hits: number;
  misses: number;
  bypasses: number;
  puts: number;
  invalidations: number;
  coalesced: number;
}

interface Entry {
  ws: string;
  version: number | null;
  value: unknown;
  expiresAt: number;
  bytes: number;
}

export const DEFAULT_METADATA_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 5_000;
/** A table definition is tens of KB and a wide one can pass 1 MB: the count cap alone let thousands of them pile up. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export class MetadataCache {
  #ttlMs: number;
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  #bytes = 0;
  #lastSweep = 0;
  readonly #now: () => number;
  /** Insertion order = recency (a hit re-inserts), so the first key is the least recently used. */
  readonly #entries = new Map<string, Entry>();
  readonly #byWorkspace = new Map<string, Set<string>>();
  readonly #inflight = new Map<string, Promise<unknown>>();
  #listenerRequired: boolean;
  #listenerUp = false;
  readonly stats: CacheStats = { hits: 0, misses: 0, bypasses: 0, puts: 0, invalidations: 0, coalesced: 0 };

  constructor(opts: MetadataCacheOptions = {}) {
    this.#ttlMs = opts.ttlMs ?? DEFAULT_METADATA_CACHE_TTL_MS;
    this.#maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#now = opts.now ?? Date.now;
    this.#listenerRequired = opts.listenerRequired ?? true;
  }

  /** Changes the TTL at runtime (DbModule applies `METADATA_CACHE_TTL_MS`); 0 disables and empties the cache. */
  configure(opts: { ttlMs?: number }): void {
    if (opts.ttlMs !== undefined) {
      this.#ttlMs = opts.ttlMs;
      if (this.#ttlMs <= 0) this.invalidateAll();
    }
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  /** True while the cache may serve or store: enabled and its invalidation channel is up. */
  get active(): boolean {
    return this.#ttlMs > 0 && (!this.#listenerRequired || this.#listenerUp);
  }

  /** Test aid: lets a cache without a listener (unit tests) serve. */
  requireListener(required: boolean): void {
    this.#listenerRequired = required;
    if (required) this.#listenerUp = false;
  }

  listenerUp(): void {
    this.#listenerUp = true;
    this.invalidateAll(); // anything missed while it was down
  }

  listenerDown(): void {
    this.#listenerUp = false;
    this.invalidateAll();
  }

  /**
   * A cached value for `(ws, kind, id)` filled at exactly `version` (`'any'`: version-independent kinds such as the
   * immutable schema name), or undefined. `verify` re-checks the value itself (workspace, id) before it is returned.
   */
  get<T>(ws: string | null, kind: string, id: string, version: number | 'any', verify?: (value: T) => boolean): T | undefined {
    if (ws === null || !this.active) {
      this.stats.bypasses++;
      return undefined;
    }
    const key = keyOf(ws, kind, id);
    const e = this.#entries.get(key);
    if (!e) {
      this.stats.misses++;
      return undefined;
    }
    if (e.ws !== ws || e.expiresAt <= this.#now() || (version !== 'any' && e.version !== version) || (verify && !verify(e.value as T))) {
      this.#delete(key);
      this.stats.misses++;
      return undefined;
    }
    this.#entries.delete(key); // LRU: most recent last
    this.#entries.set(key, e);
    this.stats.hits++;
    return structuredClone(e.value) as T;
  }

  /** Stores `value`, read at `version` (the version fetched BEFORE the reads; null = do not store). */
  put(ws: string | null, kind: string, id: string, version: number | 'any' | null, value: unknown): boolean {
    if (ws === null || version === null || !this.active) return false;
    const key = keyOf(ws, kind, id);
    this.#delete(key);
    const stored = structuredClone(value);
    const bytes = sizeOf(stored);
    if (bytes > this.#maxBytes) return false; // never fits: refuse without evicting anything
    const now = this.#now();
    this.#sweepExpired(now);
    while (this.#entries.size >= this.#maxEntries || this.#bytes + bytes > this.#maxBytes) this.#evictOldest();
    this.#bytes += bytes;
    this.#entries.set(key, { ws, version: version === 'any' ? null : version, value: stored, expiresAt: now + this.#ttlMs, bytes });
    let set = this.#byWorkspace.get(ws);
    if (!set) this.#byWorkspace.set(ws, (set = new Set()));
    set.add(key);
    this.stats.puts++;
    return true;
  }

  /**
   * Single flight: concurrent misses for the same `(ws, kind, id, version)` share one load. A follower whose leader
   * failed loads for itself. Only call with a real version (never for a dirty/bypassed transaction).
   */
  async single<T>(ws: string, kind: string, id: string, version: number, load: () => Promise<T>): Promise<T> {
    const key = `${keyOf(ws, kind, id)}\u0000${version}`;
    const running = this.#inflight.get(key) as Promise<T> | undefined;
    if (running) {
      try {
        const v = await running;
        this.stats.coalesced++;
        return structuredClone(v);
      } catch {
        return load();
      }
    }
    const p = load();
    this.#inflight.set(key, p);
    try {
      return await p;
    } finally {
      if (this.#inflight.get(key) === p) this.#inflight.delete(key);
    }
  }

  /** Drops every entry of one workspace. */
  invalidate(ws: string): void {
    this.stats.invalidations++;
    const keys = this.#byWorkspace.get(ws);
    if (keys) for (const k of [...keys]) this.#delete(k);
  }

  invalidateAll(): void {
    this.stats.invalidations++;
    this.#entries.clear();
    this.#byWorkspace.clear();
    this.#bytes = 0;
  }

  /** A `wb_metadata` notification (any process's commit): payload is a workspace id, else everything. */
  receive(payload: string | undefined): void {
    if (payload && /^[0-9a-f-]{36}$/i.test(payload)) this.invalidate(payload.toLowerCase());
    else this.invalidateAll();
  }

  #delete(key: string): void {
    const e = this.#entries.get(key);
    if (!e) return;
    this.#entries.delete(key);
    this.#bytes -= e.bytes;
    const set = this.#byWorkspace.get(e.ws);
    if (set) {
      set.delete(key);
      if (set.size === 0) this.#byWorkspace.delete(e.ws);
    }
  }

  /** Expiry is otherwise checked only when the same key is read again, so entries of finished work stayed forever. At most one scan per TTL. */
  #sweepExpired(now: number): void {
    if (now - this.#lastSweep < this.#ttlMs) return;
    this.#lastSweep = now;
    for (const [key, e] of this.#entries) if (e.expiresAt <= now) this.#delete(key);
  }

  #evictOldest(): void {
    const first = this.#entries.keys().next();
    if (!first.done) this.#delete(first.value);
  }

  /** Test aid. */
  get size(): number {
    return this.#entries.size;
  }

  /** Summed size of the stored values (what `maxBytes` bounds). */
  get bytes(): number {
    return this.#bytes;
  }
}

/** Approximate size (serialized length; Map contents count as empty). A value JSON cannot express (BigInt, cycle) is unsizeable: Infinity, so `put` refuses it. */
const sizeOf = (value: unknown): number => {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Infinity;
  }
};

const keyOf = (ws: string, kind: string, id: string): string => `${ws}\u0000${kind}\u0000${id}`;

function ttlFromEnv(): number {
  const raw = process.env.METADATA_CACHE_TTL_MS;
  if (raw === undefined || raw === '') return DEFAULT_METADATA_CACHE_TTL_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_METADATA_CACHE_TTL_MS;
}

/** The process-wide cache. Fail closed until a `MetadataListener` reports up. */
export const metadataCache = new MetadataCache({ ttlMs: ttlFromEnv() });

/** The role `tx` runs as, when known. */
export function txRole(tx: object): 'wb_app' | 'wb_ddl' | null {
  return TX_INFO.get(tx)?.role ?? null;
}

/** The workspace of a transaction, only if the cache would be usable for it. */
export function cacheWorkspace(tx: Transaction<DB>): string | null {
  return txWorkspace(tx);
}

/**
 * The committed metadata version of the transaction's workspace, to be read BEFORE the data it validates or fills (one
 * statement). Null = do not use the cache for this lookup (disabled, listener not up, or this transaction already wrote
 * metadata). A failure of the statement propagates (it is a real database error, not something to guess around).
 */
export async function metadataVersion(tx: Transaction<DB>, ws: string | null, cache: MetadataCache = metadataCache): Promise<number | null> {
  if (ws === null || !cache.active) {
    cache.stats.bypasses++;
    return null;
  }
  const r = (await sql<{ version: string; dirty: boolean }>`select version::text as version, dirty from private.metadata_state(${ws}::uuid)`.execute(tx)).rows[0];
  if (!r || r.dirty) {
    cache.stats.bypasses++;
    return null;
  }
  const v = Number(r.version);
  return Number.isSafeInteger(v) ? v : null;
}
