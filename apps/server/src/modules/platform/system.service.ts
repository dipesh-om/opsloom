import { Inject, Injectable, Logger } from '@nestjs/common';
import { type PlatformMetricsDTO, PlatformMetricsDTOSchema, type QueueStatsDTO, type SystemHealthDTO, SystemHealthDTOSchema } from '@wb/types';
import { type Transaction, sql } from 'kysely';
import type { Pool } from 'pg';
import type { DB } from '../../db/schema.generated';
import { DbService, PG_POOL } from '../../db/db.service';
import { ReplicaRouter } from '../../db/replica-router';
import { MetricsService } from '../health/metrics.service';
import { BASELINE_MS, type Totals, nextSnapshots, pickBaseline, totalsOf, windowRates } from './metrics-window';
import type { PlatformContext } from './platform-context';
import { PLATFORM_QUEUES, type PlatformQueues } from './platform-queues';
import { computeSignals, healthStatus } from './signals';

const CHECK_TIMEOUT_MS = 3_000;

const bounded = async <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('check timeout')), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

const ZERO: Totals = { at: 0, requests: 0, errors5xx: 0, jobsDone: 0, jobsRetry: 0, buckets: new Map(), durationCount: 0 };

interface Counts {
  dead_last_hour: string;
  break_glass_active: string;
  purge_pending: string;
  db_role_drift: string;
  config_drift: string;
}

/**
 * System health, signals and the metrics snapshot (D6). Aggregate only: counts, queue names and `wb_*` cron job names; no
 * workspace id, slug, name or payload is read or returned. Every part runs in parallel under a 3 s bound; a part that fails
 * (or times out) leaves its section empty and the status `degraded`, or `down` for the primary: never a 5xx.
 */
@Injectable()
export class PlatformSystemService {
  readonly #logger = new Logger('PlatformSystemService');
  readonly #startedAt = Date.now();
  #snapshots: Totals[] = [];

  constructor(
    private readonly db: DbService,
    private readonly metrics: MetricsService,
    private readonly router: ReplicaRouter<Pool>,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(PLATFORM_QUEUES) private readonly queues: PlatformQueues,
  ) {}

  /** A part's result, or null (logged) when it failed or took longer than the bound. */
  async #part<T>(name: string, run: () => Promise<T>): Promise<T | null> {
    try {
      return await bounded(run(), CHECK_TIMEOUT_MS);
    } catch (err) {
      this.#logger.warn(`system ${name} check failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** The bound that really stops slow DB work: the server cancels the statement, not just our wait for it. */
  async #limit(tx: Transaction<DB>): Promise<void> {
    await sql`select set_config('statement_timeout', ${`${CHECK_TIMEOUT_MS}ms`}, true)`.execute(tx);
  }

  async #counts(ctx: PlatformContext): Promise<Counts | null> {
    return this.#part('counts', () =>
      this.db.withPlatform(ctx, async (tx) => {
        await this.#limit(tx);
        const r = await sql<Counts>`
          select dead_last_hour::text, break_glass_active::text, purge_pending::text, db_role_drift::text, config_drift::text from private.platform_system_counts()`.execute(tx);
        return r.rows[0];
      }),
    );
  }

  async health(ctx: PlatformContext): Promise<SystemHealthDTO> {
    const started = Date.now();
    const [primary, queues, cron, counts] = await Promise.all([
      this.#part('primary', async () => {
        const t = Date.now();
        const c = await this.pool.connect();
        try {
          // transaction-local so the pooled connection keeps its own timeout
          await c.query('begin');
          await c.query(`select set_config('statement_timeout', '${CHECK_TIMEOUT_MS}ms', true)`);
          await c.query('select 1');
          await c.query('commit');
        } catch (err) {
          await c.query('rollback').catch(() => undefined);
          throw err;
        } finally {
          c.release();
        }
        return Date.now() - t;
      }),
      this.#part('queues', () => this.queues.stats(ctx)),
      this.#part('scheduler', () => this.queues.schedulerStatus(ctx)),
      this.#counts(ctx),
    ]);
    const replicas = this.router.status().map((r) => ({ name: r.id, inRotation: r.inRotation, lagSeconds: r.lagSeconds }));
    const input = {
      primary: primary === null ? ('down' as const) : ('ok' as const),
      replicasOut: replicas.filter((r) => !r.inRotation).length,
      pausedWorkspaces: (queues ?? []).reduce((a, q) => a + q.pausedWorkspaces, 0),
      deadLastHour: Number(counts?.dead_last_hour ?? 0),
      cronFailed: (cron ?? []).filter((c) => c.lastStatus === 'failed').length,
      dbRoleDrift: Number(counts?.db_role_drift ?? 0),
      configDrift: Number(counts?.config_drift ?? 0),
      breakGlassActive: Number(counts?.break_glass_active ?? 0),
      purgePending: Number(counts?.purge_pending ?? 0),
    };
    let status = healthStatus(input);
    if (status === 'ok' && [queues, cron, counts].some((p) => p === null)) status = 'degraded';
    return SystemHealthDTOSchema.parse({
      status,
      checkedAt: new Date().toISOString(),
      db: { primary: input.primary, latencyMs: primary ?? Date.now() - started, replicas },
      queues: queues ?? [],
      workers: { holders: 0, leases: 0 }, // no worker leases under BullMQ; the DTO field stays until the console drops it
      cron: cron ?? [],
      signals: computeSignals(input),
    });
  }

  async metricsSnapshot(ctx: PlatformContext): Promise<PlatformMetricsDTO> {
    const [queues, counts] = await Promise.all([this.#part('queues', () => this.queues.stats(ctx)), this.#counts(ctx)]);
    const now = Date.now();
    // the registry read is inside the bound too; when it fails the rates are zero and no snapshot is taken
    const cur = await this.#part('registry', async () => totalsOf(await this.metrics.registry.getMetricsAsJSON(), now));
    let rates = windowRates(ZERO, ZERO);
    if (cur !== null) {
      rates = windowRates(pickBaseline(this.#snapshots, now, { ...ZERO, at: this.#startedAt }), cur);
      this.#snapshots = nextSnapshots(this.#snapshots, cur, now);
    }
    return PlatformMetricsDTOSchema.parse({
      at: new Date(now).toISOString(),
      http: { requestsPerMinute: rates.requestsPerMinute, errorRate5xx: rates.errorRate5xx, p95Ms: rates.p95Ms },
      jobs: { donePerMinute: rates.donePerMinute, retriesPerMinute: rates.retriesPerMinute, deadLastHour: Number(counts?.dead_last_hour ?? 0) },
      queues: (queues ?? []) as QueueStatsDTO[],
    });
  }
}
