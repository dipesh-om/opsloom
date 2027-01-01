import { Inject, Injectable, Optional } from '@nestjs/common';
import { PlatformError } from '../../common/errors';
import { hashesEqual, hashSecret, parseApiKey } from './api-key.format';
import { IpFailureLimiter, setBounded, TokenBucket, touchEntry } from './api-key.limits';
import { parseSignature, parseTimestamp, SIGNATURE_WINDOW_SECONDS, signatureMatches } from './api-key.signature';

/** What the guard stores in `RequestContext.apiKey`. */
export interface ApiKeyPrincipal {
  id: string;
  prefix: string;
  workspaceId: string;
  name: string;
  scopes: string[];
}

export interface ApiKeyRow {
  id: string;
  workspaceId: string;
  name: string;
  keyHash: Buffer;
  scopes: string[];
  expiresAt: Date;
  revokedAt: Date | null;
  workspaceStatus: string;
  /** Every request must carry a valid signature. */
  requireSignature: boolean;
  /** The signing secret, sealed (`packSealed`); null when the key has no signing secret. Never plaintext. */
  signingSealed: Buffer | null;
}

export type ApiKeyFailureReason =
  | 'malformed' | 'unknown' | 'bad_secret' | 'revoked' | 'expired' | 'workspace_deleting'
  | 'signature_missing' | 'signature_malformed' | 'signature_stale' | 'signature_unverifiable' | 'signature_invalid' | 'signature_replayed';

/** What the guard hands over for the signature check (HMAC, see `api-key.signature.ts`). */
export interface SignedRequest {
  method: string;
  /** The request target exactly as received: path and query. */
  target: string;
  /** The exact bytes of the body (empty for none); null when a body was sent but not captured (it then cannot be verified). */
  body: Buffer | null;
  /** The raw `x-wb-signature` and `x-wb-timestamp` header values, undefined when absent. */
  signature: string | undefined;
  timestamp: string | undefined;
}

export interface ApiKeyFailure {
  reason: ApiKeyFailureReason;
  /** The key row, when the prefix matched one (never attacker-chosen text). */
  keyId: string | null;
  workspaceId: string | null;
  /** The public prefix, only when the key parsed and a row matched. */
  prefix: string | null;
  requestId: string;
  /** Audit coalesce key: the minute, plus the real key id. Never derived from attacker-chosen input. */
  coalesceKey: string;
}

/** Persistence seam of the key check (`DbApiKeyStore` in production, a fake in unit specs). */
export interface ApiKeyStore {
  /** Candidate rows for a prefix (pre-tenant, through `private.api_key_lookup`). */
  lookup(prefix: string): Promise<ApiKeyRow[]>;
  touch(workspaceId: string, id: string, requestId: string): Promise<void>;
  recordFailure(failure: ApiKeyFailure): Promise<void>;
  /**
   * Called only for a key that has already authenticated. In one transaction: opens the key's sealed signing secret, runs
   * `check` on it (the store zeroes the buffer), and for a valid signature records it so it cannot be accepted again until
   * `expiresAt` (shared by every instance). `replayed` means the same signature was already accepted.
   */
  verifyAndRecord(row: ApiKeyRow, requestId: string, signature: Buffer, expiresAt: Date, check: (secret: Buffer) => boolean): Promise<SignatureOutcome>;
}
export type SignatureOutcome = 'ok' | 'invalid' | 'replayed';

export const API_KEY_STORE = Symbol('API_KEY_STORE');
export interface ApiKeyAuthOptions {
  now?: () => number;
  /** The environment tag this instance accepts (`live` in production, else `test`); a key of the other tag is refused like any wrong key. */
  env?: 'live' | 'test';
  /** Verification cache size (least recently used entries go first). */
  cacheMax?: number;
  /** Budget of cache-miss database lookups per process: burst size, and refill per second. */
  lookupBurst?: number;
  lookupRefillPerSecond?: number;
  /** Cache-miss lookups allowed in flight at once per process. */
  maxConcurrentLookups?: number;
  /** Failed authentications allowed per client address: burst size, and refill per minute. */
  ipFailureBurst?: number;
  ipFailuresPerMinute?: number;
}
export const API_KEY_AUTH_OPTIONS = Symbol('API_KEY_AUTH_OPTIONS');

/** Verification cache window. The task allows at most 30 s; a revoke on this instance evicts at once, others wait at most this long. */
export const API_KEY_CACHE_TTL_MS = 20_000;
/** Unknown prefixes are remembered briefly so garbage cannot turn into a database lookup per request. */
const NEGATIVE_TTL_MS = 5_000;
const CACHE_MAX = 2_000;
/** Cache-miss lookups (each is a pooled transaction): 200 burst, 100 a second sustained, 8 at a time, per process. */
const LOOKUP_BURST = 200;
const LOOKUP_REFILL_PER_SECOND = 100;
const MAX_CONCURRENT_LOOKUPS = 8;
/** Failed authentications per client address: 20 burst, 20 a minute sustained. */
const IP_FAILURE_BURST = 20;
const IP_FAILURES_PER_MINUTE = 20;
const MAX_TRACKED_IPS = 10_000;
const LAST_USED_EVERY_MS = 60_000;
/** At most one failed-auth audit write per key (or per "unknown") in this window, per process. */
const FAILURE_AUDIT_EVERY_MS = 15_000;
/** Signatures remembered for replay refusal (least recently added go first). */
const REPLAY_MAX = 50_000;

const generic = (): PlatformError => new PlatformError('unauthenticated', 'Invalid API key');

/**
 * Authenticates `Authorization: Bearer wb_…` keys (FF4).
 *
 * Every refusal (malformed, unknown prefix, wrong secret, revoked, expired, workspace being deleted) is the same 401
 * `unauthenticated` / "Invalid API key", so a caller learns nothing about which keys exist. The one distinguishable
 * answer is 403 `workspace_suspended`, reachable only with a valid secret.
 *
 * The row is cached by prefix for `API_KEY_CACHE_TTL_MS`, but the secret hash is compared and the expiry checked against
 * the clock on every request. `evict(prefix)` (called by revoke) drops the cached row, so a revoke is immediate on this
 * instance; with several instances the others converge within the cache window (at most 30 s).
 *
 * Unauthenticated callers cannot turn requests into database work. A well-formed key with an unknown prefix is a cache
 * miss, and each miss is a pooled transaction, so misses are bounded three ways, all in process and checked before the
 * lookup: a per-client-address failure budget (`ipFailureBurst`, charged by every failed authentication, never by a
 * success, and only consulted on a miss, so a valid cached key still works from a busy address), a process-wide token
 * bucket (`lookupBurst`) and a cap on lookups in flight (`maxConcurrentLookups`). Exhaustion is 429 `rate_limited`
 * (not the generic 401, so a legitimate client whose cache entry just expired sees "retry", not "bad key"); it depends
 * only on load and on the caller's own failure history, never on whether the presented key exists, so it is no oracle.
 * A cached valid key never reaches any of these limits. The cache evicts least recently used first.
 */
@Injectable()
export class ApiKeyAuthService {
  readonly #now: () => number;
  readonly #env: 'live' | 'test';
  readonly #cacheMax: number;
  readonly #cache = new Map<string, { at: number; rows: ApiKeyRow[] }>();
  readonly #lookups: TokenBucket;
  readonly #maxConcurrent: number;
  #inflight = 0;
  readonly #ips: IpFailureLimiter;
  readonly #lastTouch = new Map<string, number>();
  readonly #lastFailureAudit = new Map<string, number>();
  /** `<keyId>:<signature hex>` → when the signature stops being acceptable (its timestamp plus the window). */
  readonly #seenSignatures = new Map<string, number>();

  constructor(
    @Inject(API_KEY_STORE) private readonly store: ApiKeyStore,
    @Optional() @Inject(API_KEY_AUTH_OPTIONS) opts?: ApiKeyAuthOptions,
  ) {
    this.#now = opts?.now ?? Date.now;
    this.#env = opts?.env ?? (process.env.NODE_ENV === 'production' ? 'live' : 'test');
    this.#cacheMax = opts?.cacheMax ?? CACHE_MAX;
    this.#lookups = new TokenBucket(opts?.lookupBurst ?? LOOKUP_BURST, opts?.lookupRefillPerSecond ?? LOOKUP_REFILL_PER_SECOND);
    this.#maxConcurrent = opts?.maxConcurrentLookups ?? MAX_CONCURRENT_LOOKUPS;
    this.#ips = new IpFailureLimiter(opts?.ipFailureBurst ?? IP_FAILURE_BURST, opts?.ipFailuresPerMinute ?? IP_FAILURES_PER_MINUTE, MAX_TRACKED_IPS);
  }

  /** `ip` is the trusted client address (`req.ip`); without a usable one every per-address check is skipped (never a shared bucket). */
  async authenticate(raw: string, requestId: string, ip?: string, signed?: SignedRequest): Promise<ApiKeyPrincipal> {
    try {
      return await this.#authenticate(raw, requestId, ip, signed);
    } catch (e) {
      // every refusal (not a throttle, not a suspended workspace, which needs a valid secret) is charged to the address
      if (e instanceof PlatformError && e.code === 'unauthenticated') this.#ips.fail(ip, this.#now());
      throw e;
    }
  }

  /**
   * (MIG1-T1) Cheap pre-check before a request body is read with a larger limit: is this a live key that holds `migration:write` (or, when `scopes` is given, any one of them: the config routes ask for `config:plan` / `config:apply`) (right
   * environment, known prefix, matching secret, not revoked or expired)? No signature, no `last used` write, no audit; the full
   * `authenticate` still runs afterwards. Lookups go through the same cache and limits as `authenticate`, and a refusal is
   * charged to the address; a throttle answers `false` (the caller falls back to the ordinary body limit).
   */
  async isLiveKey(raw: string, ip?: string, scopes: readonly string[] = ['migration:write']): Promise<boolean> {
    const parsed = parseApiKey(raw);
    if (!parsed || parsed.env !== this.#env) {
      this.#ips.fail(ip, this.#now());
      return false;
    }
    let rows: ApiKeyRow[];
    try {
      rows = await this.#rows(parsed.prefix, ip);
    } catch {
      return false;
    }
    const candidate = hashSecret(parsed.secret);
    const live = rows.filter((r) => hashesEqual(r.keyHash, candidate) && !r.revokedAt && r.expiresAt.getTime() > this.#now() && r.workspaceStatus !== 'deleting');
    // a valid key that merely lacks the scope is not an attack: it gets the ordinary limit, and the address is not charged
    if (live.length === 0) this.#ips.fail(ip, this.#now());
    return live.some((r) => scopes.some((s) => r.scopes.includes(s)));
  }

  async #authenticate(raw: string, requestId: string, ip: string | undefined, signed: SignedRequest | undefined): Promise<ApiKeyPrincipal> {
    const parsed = parseApiKey(raw);
    // the tag is part of the credential: a test key never works in production (nor a live key elsewhere)
    if (!parsed || parsed.env !== this.#env) return this.#refuse('malformed', null, null, requestId);
    const rows = await this.#rows(parsed.prefix, ip);
    const candidate = hashSecret(parsed.secret);
    // compare against every candidate (at most a handful on a prefix collision) without an early exit on the first
    let match: ApiKeyRow | undefined;
    for (const r of rows) if (hashesEqual(r.keyHash, candidate) && !match) match = r;
    if (!match) return this.#refuse(rows.length ? 'bad_secret' : 'unknown', rows.length === 1 ? (rows[0] as ApiKeyRow) : null, parsed.prefix, requestId);
    const now = this.#now();
    if (match.revokedAt) return this.#refuse('revoked', match, parsed.prefix, requestId);
    if (match.expiresAt.getTime() <= now) return this.#refuse('expired', match, parsed.prefix, requestId);
    if (match.workspaceStatus === 'deleting') return this.#refuse('workspace_deleting', match, parsed.prefix, requestId);
    // the signature comes after the key itself and before anything that tells a caller more (suspension, scopes)
    await this.#verifySignature(match, signed, ip, requestId, parsed.prefix);
    if (match.workspaceStatus === 'suspended') throw new PlatformError('workspace_suspended', 'Workspace is suspended');
    this.#touch(match, requestId, now);
    return { id: match.id, prefix: parsed.prefix, workspaceId: match.workspaceId, name: match.name, scopes: [...match.scopes] };
  }

  /**
   * Request signing. A signature that is present is always verified, whether or not the key requires one. Cheap checks come
   * first (nothing is opened or computed for a malformed or stale request); an address with an exhausted failure budget is
   * throttled before the secret is opened, so a leaked key without its signing secret cannot turn bad signatures into
   * database work. Every refusal here is the generic 401 and charges the address.
   */
  async #verifySignature(row: ApiKeyRow, signed: SignedRequest | undefined, ip: string | undefined, requestId: string, prefix: string): Promise<void> {
    const sig = signed?.signature;
    const ts = signed?.timestamp;
    if (sig === undefined && ts === undefined) {
      if (row.requireSignature) this.#refuse('signature_missing', row, prefix, requestId);
      return;
    }
    if (signed === undefined || sig === undefined || ts === undefined) return this.#refuse('signature_missing', row, prefix, requestId);
    if (!row.signingSealed) return this.#refuse('signature_unverifiable', row, prefix, requestId);
    const provided = parseSignature(sig);
    const seconds = parseTimestamp(ts);
    if (!provided || seconds === null) return this.#refuse('signature_malformed', row, prefix, requestId);
    const now = this.#now();
    if (Math.abs(now - seconds * 1000) > SIGNATURE_WINDOW_SECONDS * 1000) return this.#refuse('signature_stale', row, prefix, requestId);
    if (signed.body === null) return this.#refuse('signature_unverifiable', row, prefix, requestId);
    const seenKey = `${row.id}:${provided.toString('hex')}`;
    if (this.#seen(seenKey, now)) return this.#refuse('signature_replayed', row, prefix, requestId);
    if (!this.#ips.allowed(ip, now)) throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: 1 });
    const expiresAtMs = seconds * 1000 + SIGNATURE_WINDOW_SECONDS * 1000;
    const outcome = await this.store.verifyAndRecord(row, requestId, provided, new Date(expiresAtMs), (secret) =>
      signatureMatches(secret, provided, ts, signed.method, signed.target, signed.body as Buffer),
    );
    if (outcome === 'invalid') return this.#refuse('signature_invalid', row, prefix, requestId);
    // the database is the authority (it sees every instance); the local map only answers a repeat without a transaction
    setBounded(this.#seenSignatures, seenKey, expiresAtMs, REPLAY_MAX);
    if (outcome === 'replayed') return this.#refuse('signature_replayed', row, prefix, requestId);
  }

  #seen(key: string, now: number): boolean {
    const until = this.#seenSignatures.get(key);
    if (until === undefined) return false;
    if (until < now) {
      this.#seenSignatures.delete(key);
      return false;
    }
    return true;
  }

  /** Drops the cached row for a prefix (revoke on this instance is immediate). */
  evict(prefix: string): void {
    this.#cache.delete(prefix);
  }

  async #rows(prefix: string, ip: string | undefined): Promise<ApiKeyRow[]> {
    const now = this.#now();
    const hit = touchEntry(this.#cache, prefix);
    if (hit && now - hit.at < (hit.rows.length ? API_KEY_CACHE_TTL_MS : NEGATIVE_TTL_MS)) return hit.rows;
    // a cache miss costs a pooled database transaction: bounded before it is spent
    if (!this.#ips.allowed(ip, now) || this.#inflight >= this.#maxConcurrent || !this.#lookups.take(now)) {
      throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: 1 });
    }
    this.#inflight += 1;
    let rows: ApiKeyRow[];
    try {
      rows = await this.store.lookup(prefix);
    } finally {
      this.#inflight -= 1;
    }
    setBounded(this.#cache, prefix, { at: now, rows }, this.#cacheMax);
    return rows;
  }

  /** last_used_at, at most once a minute per key; fire and forget: it never delays or fails a request. */
  #touch(row: ApiKeyRow, requestId: string, now: number): void {
    const last = this.#lastTouch.get(row.id);
    if (last !== undefined && now - last < LAST_USED_EVERY_MS) return;
    setBounded(this.#lastTouch, row.id, now, this.#cacheMax);
    void this.store.touch(row.workspaceId, row.id, requestId).catch(() => undefined);
  }

  #refuse(reason: ApiKeyFailureReason, row: ApiKeyRow | null, prefix: string | null, requestId: string): never {
    const now = this.#now();
    const bucket = row?.id ?? 'unknown';
    const last = this.#lastFailureAudit.get(bucket);
    if (last === undefined || now - last >= FAILURE_AUDIT_EVERY_MS) {
      setBounded(this.#lastFailureAudit, bucket, now, this.#cacheMax);
      const minute = new Date(now).toISOString().slice(0, 16);
      // The coalesce key never contains request-chosen text: only the minute and a real key id.
      const failure: ApiKeyFailure = {
        reason,
        keyId: row?.id ?? null,
        workspaceId: row?.workspaceId ?? null,
        prefix: row ? prefix : null,
        requestId,
        coalesceKey: `${minute}:${bucket}`,
      };
      void this.store.recordFailure(failure).catch(() => undefined);
    }
    throw generic();
  }
}
