import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { isUuid } from '@wb/types';
import type { Transaction } from 'kysely';
import type { Counter } from 'prom-client';
import { afterCommit } from '../../db/after-commit';
import type { DB } from '../../db/schema.generated';
import { MetricsService } from '../../modules/health/metrics.service';
import { PlatformError } from '../errors';
import { dekAad, KEK_PROVIDER, type KekProvider } from './kek-provider';
import { KEY_STORE, type KeyRow, type KeyStore } from './key-store';

// Spec 2026-10-03 section 12: one DEK per workspace (wrapped by the KEK), AES-256-GCM per secret.
//
// Known limitations (accepted, not fixed here):
// - A DEK created in a transaction stays in that transaction's local map even if a SAVEPOINT that created it is rolled
//   back while the transaction goes on; a later seal in the same transaction could use a key whose row is gone (the
//   insert of the secret then fails its key check or the transaction rolls back; nothing is committed under it).
/** What is stored in `private.secrets` next to the row id and name. `ciphertext` has the 16-byte GCM tag appended. */
export interface SealedSecret {
  dekVersion: number;
  nonce: Buffer;
  ciphertext: Buffer;
}

export interface SecretBoxOptions {
  /** Workspaces whose unwrapped DEKs are cached (LRU). Default 1000. */
  maxEntries?: number;
  /** How long a cached entry lives. Default 10 minutes. */
  ttlMs?: number;
  now?: () => number;
}
const SECRET_BOX_OPTIONS = Symbol('SECRET_BOX_OPTIONS');

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DEK_BYTES = 32;
const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** The AAD of a secret: a ciphertext copied to another workspace, name or row id fails to decrypt. */
export function secretAad(ws: string, name: string, id: string): Buffer {
  if (!isUuid(ws) || !isUuid(id) || typeof name !== 'string' || name === '') throw new Error('secret box: workspace and id must be UUIDs and the name non-empty');
  return Buffer.from(`wb:secret:v1:${ws.toLowerCase()}:${normaliseName(name)}:${id.toLowerCase()}`, 'utf8');
}

const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
/** Lower-cases the ids embedded in a wrapper-built name (see secret-names.ts); an inflow name keeps its free-form part verbatim. */
function normaliseName(name: string): string {
  if (name.startsWith('connector:') || name.startsWith('payments:') || name.startsWith('sv:')) return name.replace(UUID_RE, (m) => m.toLowerCase());
  if (name.startsWith('inflow:')) {
    const i = name.indexOf(':', 'inflow:'.length);
    return i < 0 ? name : `${name.slice(0, i).toLowerCase()}${name.slice(i)}`;
  }
  return name;
}

interface CacheEntry {
  expiresAt: number;
  active: number | null;
  deks: Map<number, Buffer>;
}
interface LocalEntry {
  active: number;
  deks: Map<number, Buffer>;
}

const notReady = (): PlatformError => new PlatformError('not_ready', 'The secret store is not available');
const undecryptable = (): PlatformError => new PlatformError('internal', 'A secret could not be decrypted');

/**
 * Seals and opens secrets for the callers (`SecretsService`, `InflowSecretStore`, payments). Every call takes the
 * caller's transaction because a DEK cache miss reads `private.workspace_keys` through the tenant-checked helpers.
 *
 * - DEKs are cached unwrapped in process memory: LRU of `maxEntries` workspaces, `ttlMs` lifetime, buffers zeroed on
 *   eviction. Callers get a COPY that they zero after use, so an eviction can never zero a key that is in use. No
 *   plaintext secret is ever cached.
 * - A DEK created in a transaction is used inside it at once but cached only after COMMIT (a rolled-back DEK must never
 *   outlive its row).
 * - Any KEK failure (outage, permission, integrity) is a 503 `not_ready`; the provider's message is never logged or echoed.
 */
@Injectable()
export class SecretBox {
  readonly #log = new Logger(SecretBox.name);
  readonly #cache = new Map<string, CacheEntry>();
  readonly #local = new WeakMap<object, Map<string, LocalEntry>>();
  readonly #max: number;
  readonly #ttl: number;
  readonly #now: () => number;
  readonly #kmsCalls?: Counter<'op'>;
  readonly #cacheHits?: Counter<never>;

  constructor(
    @Inject(KEK_PROVIDER) private readonly kek: KekProvider,
    @Inject(KEY_STORE) private readonly store: KeyStore,
    @Optional() metrics?: MetricsService,
    @Optional() @Inject(SECRET_BOX_OPTIONS) opts?: SecretBoxOptions,
  ) {
    this.#max = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#ttl = opts?.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = opts?.now ?? Date.now;
    this.#kmsCalls = metrics?.counter({ name: 'wb_kms_calls_total', help: 'KEK calls (wrap, unwrap, primary) made for workspace DEKs', labelNames: ['op'] });
    this.#cacheHits = metrics?.counter({ name: 'wb_secret_box_cache_hits_total', help: 'DEK lookups served from the in-process cache' });
  }

  /** Encrypts `plaintext` under the workspace's active DEK (created on first use) with a fresh random nonce. */
  async seal(tx: Transaction<DB>, ws: string, name: string, id: string, plaintext: string): Promise<SealedSecret> {
    const pt = Buffer.from(plaintext, 'utf8');
    try {
      return await this.sealBytes(tx, ws, name, id, pt);
    } finally {
      pt.fill(0);
    }
  }

  /**
   * A key derived from the workspace's active DEK for `purpose` (HMAC-SHA256 over a labelled message): stable until the DEK
   * rotates, never the DEK itself, and different per workspace and purpose. For keyed hashes that must not be brute-forceable.
   * Like `seal`, it creates the workspace's first DEK when it has none, and a KEK failure throws (no fallback key). The caller zeroes the result.
   */
  async derive(tx: Transaction<DB>, ws: string, purpose: string): Promise<Buffer> {
    ws = ws.toLowerCase();
    const { dek } = await this.#activeDek(tx, ws);
    try {
      return createHmac('sha256', dek).update(`wb:derive:${ws}:${purpose}`, 'utf8').digest();
    } finally {
      dek.fill(0);
    }
  }

  /** `seal` of a buffer (the caller zeroes it). */
  async sealBytes(tx: Transaction<DB>, ws: string, name: string, id: string, pt: Buffer): Promise<SealedSecret> {
    ws = ws.toLowerCase(); // the cache and `tx`-local maps are keyed by the workspace id: one spelling
    const aad = secretAad(ws, name, id);
    const { version, dek } = await this.#activeDek(tx, ws);
    try {
      const nonce = randomBytes(NONCE_BYTES);
      const c = createCipheriv('aes-256-gcm', dek, nonce);
      c.setAAD(aad);
      const body = Buffer.concat([c.update(pt), c.final()]);
      return { dekVersion: version, nonce, ciphertext: Buffer.concat([body, c.getAuthTag()]) };
    } finally {
      dek.fill(0);
    }
  }

  /** Decrypts; any mismatch (workspace, name, id, nonce, tag, ciphertext) throws `internal` and reveals nothing. */
  async open(tx: Transaction<DB>, ws: string, name: string, id: string, sealed: SealedSecret): Promise<string> {
    const pt = await this.openBytes(tx, ws, name, id, sealed);
    try {
      return pt.toString('utf8');
    } finally {
      pt.fill(0);
    }
  }

  /** `open` returning a buffer the caller zeroes. */
  async openBytes(tx: Transaction<DB>, ws: string, name: string, id: string, sealed: SealedSecret): Promise<Buffer> {
    ws = ws.toLowerCase();
    const aad = secretAad(ws, name, id);
    if (sealed.nonce.length !== NONCE_BYTES || sealed.ciphertext.length < TAG_BYTES || !Number.isInteger(sealed.dekVersion)) throw undecryptable();
    const dek = await this.#dekAt(tx, ws, sealed.dekVersion);
    try {
      const d = createDecipheriv('aes-256-gcm', dek, sealed.nonce);
      d.setAAD(aad);
      d.setAuthTag(sealed.ciphertext.subarray(sealed.ciphertext.length - TAG_BYTES));
      return Buffer.concat([d.update(sealed.ciphertext.subarray(0, sealed.ciphertext.length - TAG_BYTES)), d.final()]);
    } catch {
      throw undecryptable();
    } finally {
      dek.fill(0);
    }
  }

  /**
   * Creates DEK n+1 (the new active one) and returns `{from: n, to: n+1}`, or null when the workspace has no DEK yet
   * (nothing to rotate). The caller re-encrypts the secrets in the same transaction (`SecretsAdminService`).
   */
  async rotateDek(tx: Transaction<DB>, ws: string): Promise<{ from: number; to: number } | null> {
    ws = ws.toLowerCase();
    const cur = await this.store.get(tx, ws, null);
    if (!cur) return null;
    const { row, dek } = await this.#create(tx, ws, cur.version + 1);
    this.#adopt(tx, ws, row.version, dek, true);
    return { from: cur.version, to: row.version };
  }

  /** Re-wraps every DEK of the workspace that the KEK did not wrap with its primary version. Returns how many. */
  async rewrapDeks(tx: Transaction<DB>, ws: string): Promise<number> {
    ws = ws.toLowerCase();
    const rows = await this.store.list(tx, ws);
    if (rows.length === 0) return 0;
    const primary = await this.#kek('primary', () => this.kek.primaryName());
    let n = 0;
    for (const row of rows) {
      if (row.kekName === primary) continue;
      const dek = await this.#unwrap(ws, row);
      try {
        const w = await this.#kek('wrap', () => this.kek.wrap(dek, dekAad(ws, row.version)));
        await this.store.rewrap(tx, ws, row.version, w.wrapped, w.kekName);
        n++;
      } finally {
        dek.fill(0);
      }
    }
    return n;
  }

  /** Test and shutdown hook: zeroes and drops every cached DEK. */
  clearCache(): void {
    for (const e of this.#cache.values()) this.#zero(e);
    this.#cache.clear();
  }

  /** Test probe: every buffer the cache holds (all DEK-sized). */
  cachedBuffers(): Buffer[] {
    return [...this.#cache.values()].flatMap((e) => [...e.deks.values()]);
  }

  get cacheSize(): number {
    return this.#cache.size;
  }

  // ---- DEK access ---------------------------------------------------------------------------------------------------

  async #activeDek(tx: Transaction<DB>, ws: string): Promise<{ version: number; dek: Buffer }> {
    const l = this.#local.get(tx)?.get(ws);
    if (l) return { version: l.active, dek: Buffer.from(l.deks.get(l.active)!) };
    // The active version is read from the database on every seal (another instance may have rotated); the cache only
    // spares the KEK call for the DEK bytes of a (workspace, version).
    const hit = this.#cacheGet(ws);
    const row = await this.store.get(tx, ws, null);
    if (row) {
      const dek = hit?.deks.get(row.version);
      if (dek) {
        this.#cacheHits?.inc();
        this.#cachePut(ws, row.version, Buffer.from(dek), true);
        return { version: row.version, dek: Buffer.from(dek) };
      }
      const fresh = await this.#unwrap(ws, row);
      this.#cachePut(ws, row.version, Buffer.from(fresh), true);
      return { version: row.version, dek: fresh };
    }
    const { row: made, dek } = await this.#create(tx, ws, 1);
    this.#adopt(tx, ws, made.version, dek, true);
    return { version: made.version, dek: Buffer.from(dek) };
  }

  async #dekAt(tx: Transaction<DB>, ws: string, version: number): Promise<Buffer> {
    const l = this.#local.get(tx)?.get(ws)?.deks.get(version);
    if (l) return Buffer.from(l);
    const hit = this.#cacheGet(ws)?.deks.get(version);
    if (hit) {
      this.#cacheHits?.inc();
      return Buffer.from(hit);
    }
    const row = await this.store.get(tx, ws, version);
    if (!row) throw undecryptable();
    const fresh = await this.#unwrap(ws, row);
    this.#cachePut(ws, version, Buffer.from(fresh), false);
    return fresh;
  }

  /** Generates a DEK, wraps it and inserts `version`; when another creator won the insert, returns the stored (winning) DEK. */
  async #create(tx: Transaction<DB>, ws: string, version: number): Promise<{ row: KeyRow; dek: Buffer }> {
    const dek = randomBytes(DEK_BYTES);
    try {
      const w = await this.#kek('wrap', () => this.kek.wrap(dek, dekAad(ws, version)));
      const row = await this.store.create(tx, ws, version, w.wrapped, w.kekName);
      if (row.wrappedDek.equals(w.wrapped)) return { row, dek };
      dek.fill(0);
      return { row, dek: await this.#unwrap(ws, row) };
    } catch (err) {
      dek.fill(0);
      throw err;
    }
  }

  /** Makes a DEK created in `tx` usable inside it and, once `tx` commits, cached. Takes ownership of `dek`. */
  #adopt(tx: Transaction<DB>, ws: string, version: number, dek: Buffer, active: boolean): void {
    let m = this.#local.get(tx);
    if (!m) this.#local.set(tx, (m = new Map()));
    let e = m.get(ws);
    if (!e) m.set(ws, (e = { active: version, deks: new Map() }));
    e.deks.set(version, dek);
    if (active) e.active = version;
    const cached = Buffer.from(dek);
    const registered = afterCommit(tx, () => this.#cachePut(ws, version, cached, active));
    if (!registered) cached.fill(0);
  }

  async #unwrap(ws: string, row: KeyRow): Promise<Buffer> {
    const dek = await this.#kek('unwrap', () => this.kek.unwrap(row.wrappedDek, dekAad(ws, row.version), row.kekName));
    if (dek.length !== DEK_BYTES) {
      dek.fill(0);
      throw notReady();
    }
    return dek;
  }

  async #kek<T>(op: 'wrap' | 'unwrap' | 'primary', fn: () => Promise<T>): Promise<T> {
    this.#kmsCalls?.inc({ op });
    try {
      return await fn();
    } catch {
      // the provider's message can name resources: log the operation only
      this.#log.warn(`KEK ${op} failed`);
      throw notReady();
    }
  }

  // ---- cache --------------------------------------------------------------------------------------------------------

  #cacheGet(ws: string): CacheEntry | undefined {
    const e = this.#cache.get(ws);
    if (!e) return undefined;
    if (e.expiresAt <= this.#now()) {
      this.#cache.delete(ws);
      this.#zero(e);
      return undefined;
    }
    // LRU: most recently used last
    this.#cache.delete(ws);
    this.#cache.set(ws, e);
    return e;
  }

  /** Takes ownership of `dek`. A DEK already cached for the version is kept (and the duplicate zeroed). */
  #cachePut(ws: string, version: number, dek: Buffer, active: boolean): void {
    let e = this.#cacheGet(ws);
    if (!e) {
      e = { expiresAt: this.#now() + this.#ttl, active: null, deks: new Map() };
      this.#cache.set(ws, e);
      while (this.#cache.size > this.#max) {
        const oldest = this.#cache.keys().next().value as string;
        const ev = this.#cache.get(oldest)!;
        this.#cache.delete(oldest);
        this.#zero(ev);
      }
    }
    const existing = e.deks.get(version);
    if (existing) dek.fill(0);
    else e.deks.set(version, dek);
    if (active && (e.active === null || version > e.active)) e.active = version;
  }

  #zero(e: CacheEntry): void {
    for (const b of e.deks.values()) b.fill(0);
    e.deks.clear();
  }
}
