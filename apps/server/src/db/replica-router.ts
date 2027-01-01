import { Injectable, Logger } from '@nestjs/common';
import { lsnValue } from './lsn';

// 02-interfaces.md §4/§8, decision X6 (03-interface-resolutions.md), Rev 7b F11/F13, spec §2.12.1.

/** Why `pick()` chose the primary, or `ok` for a replica. Frozen (used verbatim in logs and metrics). */
export type ReplicaReason = 'ok' | 'lsn_behind' | 'lag' | 'unhealthy' | 'none_configured' | 'ddl_in_progress' | 'break_glass';

export interface ReplicaPick<P extends RouterPoolLike = RouterPoolLike> {
  target: 'replica' | 'primary';
  pool: P;
  replicaId?: string;
  reason: ReplicaReason;
}

export interface ReplicaStatus {
  id: string;
  inRotation: boolean;
  lagSeconds: number | null;
}

/** The subset of `pg.PoolClient` the router uses (a fake in unit tests). */
export interface RouterPoolClientLike {
  query<T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(err?: unknown): void;
}

/** The subset of `pg.Pool` the router uses: one connection at a time, checked out and released per statement/transaction. */
export interface RouterPoolLike {
  connect(): Promise<RouterPoolClientLike>;
  /** Optional (fakes in unit tests need not implement it): closed by `ReplicaRouter.close()`. */
  end?(): Promise<void>;
}

export interface ReplicaRouterOptions<P extends RouterPoolLike = RouterPoolLike> {
  /** From `DATABASE_URL_READ` (§8): empty/absent = none configured. */
  replicas?: { id: string; pool: P }[];
  primaryPool: P;
  /** Injectable clock (tests advance it instead of using real timers). */
  now?: () => number;
  /** Background probe cadence; also the "must not be older than" bound outside a `minLsn` refresh. Default 1000 ms. */
  probeIntervalMs?: number;
  /** `minLsn`-driven consistency: a cache older than this, with a newer `minLsn` requested, is refreshed. Default 250 ms. */
  replayCacheMs?: number;
  /** Default 2 s. */
  lagLimitSeconds?: number;
  /** Default 30 s. */
  downMs?: number;
  /** Default 1000 ms (F13). */
  primaryLsnCacheMs?: number;
  /** Default 1000 ms (F11). */
  ddlCacheMs?: number;
  /** Per-probe network timeout. Default 500 ms. */
  probeTimeoutMs?: number;
}

/** Sentinel `lastProbeAt`: never probed yet (distinct from a real timestamp, which may itself be 0 on a fake clock). */
const NEVER_PROBED = -Infinity;

interface ReplicaState<P extends RouterPoolLike> {
  id: string;
  pool: P;
  replayLsn: string | null;
  lagSeconds: number | null;
  lastProbeAt: number;
  downUntil: number | null;
  downReason: ReplicaReason | null;
}

const PROBE_SQL = `select pg_is_in_recovery() as in_recovery, pg_last_wal_replay_lsn()::text as replay_lsn,
  extract(epoch from now() - pg_last_xact_replay_timestamp()) as lag_seconds`;
const PRIMARY_LSN_SQL = `select pg_current_wal_lsn()::text as lsn`;
const DDL_FLAG_SQL = `select exists (select 1 from data_tables where workspace_id = $1 and ddl_in_progress) as exists`;

/** `DATABASE_URL_READ`: comma-separated, unset/empty = none configured. */
export function parseReplicaUrls(raw: string | undefined | null): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Rejects after `ms`; never leaves a dangling timer. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`replica probe timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e as Error);
      },
    );
  });
}

/**
 * Routes `DbService.withTenantRead` between the primary and a read replica (spec §2.12.1, decision X6). Owns the
 * replica pools' probing (health, replay LSN, lag), the primary-LSN cache used for the F13 clamp, and the per-workspace
 * `ddl_in_progress` flag (F11). Never chosen for writes, transitions, checks, in-commit effects, Inflow upserts, outbox
 * or DDL — `DbService.withTenantRead` is the only caller.
 *
 * All freshness checks happen inside `pick()`/`replayedPast()`/`primaryLsn()` themselves (no reliance on the
 * background timer for correctness), so unit tests can drive everything through a fake clock and fake pools without
 * starting `start()`. In production `DbModule` calls `start()` so `status()` (readiness) stays warm even between reads.
 */
@Injectable()
export class ReplicaRouter<P extends RouterPoolLike = RouterPoolLike> {
  readonly #replicas: ReplicaState<P>[];
  readonly #primaryPool: P;
  readonly #now: () => number;
  readonly #probeIntervalMs: number;
  readonly #replayCacheMs: number;
  readonly #lagLimitSeconds: number;
  readonly #downMs: number;
  readonly #primaryLsnCacheMs: number;
  readonly #ddlCacheMs: number;
  readonly #probeTimeoutMs: number;
  readonly #logger = new Logger('ReplicaRouter');

  #primaryLsn: string | null = null;
  #primaryLsnAt = 0;
  #ddlCache = new Map<string, { value: boolean; at: number }>();
  #rrIndex = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(opts: ReplicaRouterOptions<P>) {
    this.#replicas = (opts.replicas ?? []).map((r) => ({
      id: r.id,
      pool: r.pool,
      replayLsn: null,
      lagSeconds: null,
      lastProbeAt: NEVER_PROBED,
      downUntil: null,
      downReason: null,
    }));
    this.#primaryPool = opts.primaryPool;
    this.#now = opts.now ?? (() => Date.now());
    this.#probeIntervalMs = opts.probeIntervalMs ?? 1_000;
    this.#replayCacheMs = opts.replayCacheMs ?? 250;
    this.#lagLimitSeconds = opts.lagLimitSeconds ?? 2;
    this.#downMs = opts.downMs ?? 30_000;
    this.#primaryLsnCacheMs = opts.primaryLsnCacheMs ?? 1_000;
    this.#ddlCacheMs = opts.ddlCacheMs ?? 1_000;
    this.#probeTimeoutMs = opts.probeTimeoutMs ?? 500;
  }

  /** True when no replica is configured (`DATABASE_URL_READ` unset/empty). */
  get configured(): boolean {
    return this.#replicas.length > 0;
  }

  /**
   * Chooses where a `withTenantRead` transaction runs. `opts.workspaceId` (Rev 7b F11) is internal to `DbService`;
   * `withTenantRead`'s own signature only takes `minLsn`.
   */
  async pick(minLsn: string | null, opts: { workspaceId?: string; breakGlass?: boolean } = {}): Promise<ReplicaPick<P>> {
    // (Track X) a break-glass reader never uses a replica: the grant's liveness is judged on the primary
    if (opts.breakGlass) return { target: 'primary', pool: this.#primaryPool, reason: 'break_glass' };
    if (this.#replicas.length === 0) return { target: 'primary', pool: this.#primaryPool, reason: 'none_configured' };

    if (opts.workspaceId && (await this.#ddlInProgress(opts.workspaceId))) {
      return { target: 'primary', pool: this.#primaryPool, reason: 'ddl_in_progress' };
    }

    const clamped = await this.#clamp(minLsn);
    const wanted = clamped ? lsnValue(clamped) : null;

    const n = this.#replicas.length;
    const start = this.#rrIndex++ % n;
    let downReason: ReplicaReason | null = null;
    for (let i = 0; i < n; i++) {
      const r = this.#replicas[(start + i) % n];
      if (this.#isDown(r)) {
        downReason ??= r.downReason;
        continue;
      }
      const fresh = await this.#ensureFresh(r, wanted);
      if (!fresh) {
        // #ensureFresh already marked it down on a failed probe or excess lag.
        downReason ??= r.downReason;
        continue;
      }
      if (wanted !== null) {
        const have = r.replayLsn ? lsnValue(r.replayLsn) : null;
        if (have === null || have < wanted) {
          downReason ??= 'lsn_behind';
          continue;
        }
      }
      return { target: 'replica', pool: r.pool, replicaId: r.id, reason: 'ok' };
    }
    return { target: 'primary', pool: this.#primaryPool, reason: downReason ?? 'unhealthy' };
  }

  /** True when every in-rotation replica's (freshly probed) replay LSN is at or past `lsn`, or none is configured. */
  async replayedPast(lsn: string): Promise<boolean> {
    if (this.#replicas.length === 0) return true;
    const want = lsnValue(lsn);
    if (want === null) return false;
    for (const r of this.#replicas) {
      if (this.#isDown(r)) continue;
      await this.#probeOne(r);
      const have = r.replayLsn ? lsnValue(r.replayLsn) : null;
      if (have === null || have < want) return false;
    }
    return true;
  }

  /**
   * The primary's `pg_current_wal_lsn()`, cached ≤ `primaryLsnCacheMs` (F13). `fresh: true` bypasses the cache (and
   * never falls back to a stale value): for an LSN that must not predate a commit that already happened.
   */
  async primaryLsn(opts: { fresh?: boolean } = {}): Promise<string> {
    const v = await this.#refreshPrimaryLsn(opts.fresh === true);
    if (v === null) throw new Error('ReplicaRouter: primary LSN unavailable');
    return v;
  }

  /** Marks a replica out of rotation for `downMs` (e.g. a connection/server error mid-`withTenantRead`). */
  markDown(replicaId: string, reason: ReplicaReason = 'unhealthy'): void {
    const r = this.#replicas.find((x) => x.id === replicaId);
    if (r) this.#markDown(r, reason);
  }

  status(): ReplicaStatus[] {
    return this.#replicas.map((r) => ({ id: r.id, inRotation: !this.#isDown(r), lagSeconds: r.lagSeconds }));
  }

  /** Starts the background 1 s probe (health, replay LSN, primary LSN). Idempotent. */
  start(): void {
    if (this.#timer || this.#replicas.length === 0) return;
    this.#timer = setInterval(() => {
      this.#refreshPrimaryLsn().catch(() => undefined);
      for (const r of this.#replicas) if (!this.#isDown(r)) this.#probeOne(r).catch(() => undefined);
    }, this.#probeIntervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Stops the background probe and ends every replica pool `DbModule` handed the router (never the primary pool — that belongs to `DbModule`/`DbService`). */
  async close(): Promise<void> {
    this.stop();
    await Promise.all(this.#replicas.map((r) => r.pool.end?.()));
  }

  #isDown(r: ReplicaState<P>): boolean {
    return r.downUntil !== null && this.#now() < r.downUntil;
  }

  #markDown(r: ReplicaState<P>, reason: ReplicaReason): void {
    r.downUntil = this.#now() + this.#downMs;
    r.downReason = reason;
  }

  /** Refreshes `r`'s probe when never probed, when stale past `probeIntervalMs`, or when `minLsn` needs a fresher read. */
  async #ensureFresh(r: ReplicaState<P>, wanted: bigint | null): Promise<boolean> {
    if (r.lastProbeAt === NEVER_PROBED) return this.#probeOne(r);
    const age = this.#now() - r.lastProbeAt;
    const minLsnNeedsRefresh = wanted !== null && age > this.#replayCacheMs && (r.replayLsn === null || (lsnValue(r.replayLsn) ?? 0n) < wanted);
    if (minLsnNeedsRefresh || age >= this.#probeIntervalMs) {
      return this.#probeOne(r);
    }
    return true;
  }

  async #probeOne(r: ReplicaState<P>): Promise<boolean> {
    try {
      const primary = await this.#refreshPrimaryLsn();
      const rows = await withTimeout(
        this.#queryOne<{ in_recovery: boolean; replay_lsn: string | null; lag_seconds: number | string | null }>(r.pool, PROBE_SQL),
        this.#probeTimeoutMs,
      );
      r.lastProbeAt = this.#now();
      if (!rows || rows.in_recovery !== true) {
        this.#markDown(r, 'unhealthy');
        return false;
      }
      r.replayLsn = rows.replay_lsn ?? r.replayLsn;
      const pv = primary ? lsnValue(primary) : null;
      const rv = r.replayLsn ? lsnValue(r.replayLsn) : null;
      // An idle primary (nothing new since the replica's last replay) never looks lagged.
      const primaryAhead = pv !== null && rv !== null && pv > rv;
      r.lagSeconds = primaryAhead ? Number(rows.lag_seconds ?? 0) : 0;
      if (r.lagSeconds > this.#lagLimitSeconds) {
        this.#markDown(r, 'lag');
        return false;
      }
      r.downUntil = null;
      r.downReason = null;
      return true;
    } catch (err) {
      r.lastProbeAt = this.#now();
      this.#markDown(r, 'unhealthy');
      this.#logger.warn(`replica ${r.id} probe failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async #refreshPrimaryLsn(fresh = false): Promise<string | null> {
    const age = this.#now() - this.#primaryLsnAt;
    if (!fresh && this.#primaryLsn !== null && age <= this.#primaryLsnCacheMs) return this.#primaryLsn;
    try {
      const row = await this.#queryOne<{ lsn: string | null }>(this.#primaryPool, PRIMARY_LSN_SQL);
      if (row?.lsn) {
        this.#primaryLsn = row.lsn;
        this.#primaryLsnAt = this.#now();
      }
    } catch (err) {
      this.#logger.warn(`primary LSN read failed: ${err instanceof Error ? err.message : String(err)}`);
      if (fresh) return null;
    }
    return this.#primaryLsn;
  }

  /** (F13) A `minLsn` above the cached primary LSN is clamped to it; malformed values are treated as absent. */
  async #clamp(minLsn: string | null): Promise<string | null> {
    if (minLsn === null) return null;
    const mv = lsnValue(minLsn);
    if (mv === null) return null;
    const primary = await this.#refreshPrimaryLsn();
    if (primary === null) return minLsn;
    const pv = lsnValue(primary);
    if (pv !== null && mv > pv) {
      this.#logger.debug(`min_lsn_clamped ${JSON.stringify({ given: minLsn, clamped: primary })}`);
      return primary;
    }
    return minLsn;
  }

  /** (F11) Read from the primary only; cached per workspace ≤ `ddlCacheMs`. */
  async #ddlInProgress(workspaceId: string): Promise<boolean> {
    const now = this.#now();
    const cached = this.#ddlCache.get(workspaceId);
    if (cached && now - cached.at <= this.#ddlCacheMs) return cached.value;
    try {
      const value = await this.#queryDdlFlag(workspaceId);
      this.#ddlCache.set(workspaceId, { value, at: now });
      return value;
    } catch (err) {
      this.#logger.warn(`ddl_in_progress check failed for ${workspaceId}: ${err instanceof Error ? err.message : String(err)}`);
      return cached?.value ?? false;
    }
  }

  /** `set local role wb_app` + worker claims for `workspaceId` (mirrors `DbService.withWorker`), then the flag select. */
  async #queryDdlFlag(workspaceId: string): Promise<boolean> {
    const client = await this.#primaryPool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('role', 'wb_app', true), set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ role: 'wb_worker', workspace_id: workspaceId }),
      ]);
      const r = await client.query<{ exists: boolean }>(DDL_FLAG_SQL, [workspaceId]);
      await client.query('commit');
      return r.rows[0]?.exists === true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async #queryOne<T extends Record<string, unknown>>(pool: P, text: string, params?: unknown[]): Promise<T | undefined> {
    const client = await pool.connect();
    try {
      return (await client.query<T>(text, params)).rows[0];
    } finally {
      client.release();
    }
  }
}
