import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { sql } from 'kysely';
import type { Pool } from 'pg';
import {
  collectDefaultMetrics,
  Counter,
  type CounterConfiguration,
  Gauge,
  type GaugeConfiguration,
  Histogram,
  type HistogramConfiguration,
  type Metric,
  Registry,
} from 'prom-client';
import { DbService } from '../../db/db.service';
import { ReplicaRouter } from '../../db/replica-router';
import { JOBS_CONFIG, type JobsConfig } from '../jobs/jobs.config';
import { registerPlatformCollectors } from './platform-collectors';
import { OUTBOX_QUEUES } from '../jobs/bullmq-transport';

/**
 * The app's one Prometheus registry (Track N Task 12), provided by HealthModule. One per Nest app (never prom-client's
 * global default registry), so several apps in one process (tests) never collide. `/metrics` serves exactly this.
 */
export const METRICS_REGISTRY = Symbol('METRICS_REGISTRY');

/** `wb_jobs_total` outcome label. `retry` covers every failure that is not a death (incl. pauses and kept messages). */
export type JobOutcome = 'done' | 'retry' | 'dead';

/** HTTP latency buckets (seconds). */
const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** How long the DB-derived gauges (`wb_queue_depth`, `wb_queue_paused_workspaces`) are served from cache. */
const DB_GAUGE_TTL_MS = 5_000;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Metrics of the platform service, served by `GET /metrics` (public, Prometheus text format 0.0.4; 02 §3
 * HealthModule). No label carries an id or slug: `route` is the route pattern, queues and kinds are bounded sets, and
 * no workspace id appears anywhere.
 *
 * - (Task 12) `wb_http_requests_total{method,route,status}`, `wb_http_request_duration_seconds{method,route}`
 *   (MetricsMiddleware → `httpRequest`); `wb_jobs_total{queue,kind,outcome}` (JobsRunner → `jobOutcome`);
 *   `wb_queue_depth{queue}` (gauge collected on scrape from the live outbox rows, `private.queue_outbox_depths`, cached 5 s); prom-client default process metrics.
 * - (Task 13e, Rev 7 H8 / Rev 7b F1) `wb_queue_backpressure_total{producer}` (`backpressure`),
 *   `wb_queue_paused_workspaces{queue}` (gauge collected on scrape from `queue_outbox`).
 * - `wb_job_on_dead_failed_total{queue}` (`onDeadFailed`): an onDead that failed in the finish transaction and every retry.
 *
 * Other modules add series with the get-or-create `counter` / `gauge` / `histogram` (a gauge's `collect` runs on every
 * scrape; a collector must not throw — catch and leave the series empty).
 */
@Injectable()
export class MetricsService {
  readonly #logger = new Logger('MetricsService');
  readonly #httpRequests: Counter<'method' | 'route' | 'status'>;
  readonly #httpDuration: Histogram<'method' | 'route'>;
  readonly #jobs: Counter<'queue' | 'kind' | 'outcome'>;
  readonly #backpressure: Counter<'producer'>;
  readonly #onDeadFailed: Counter<'queue'>;
  readonly #dbReads: Counter<'target' | 'reason'>;
  readonly #dbReadRetries: Counter<never>;
  // /metrics is public, so the DB-derived gauges are collected at most once per DB_GAUGE_TTL_MS, by one shared refresh
  #dbSnapshot: { at: number; depths: [string, number][]; paused: [string, number][] } | null = null;
  #dbRefresh: Promise<void> | null = null;

  constructor(
    @Inject(METRICS_REGISTRY) readonly registry: Registry,
    private readonly db: DbService,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
    private readonly replicaRouter: ReplicaRouter<Pool>,
    /** Injected in tests (a fake clock for the DB gauge cache). */
    @Optional() private readonly now: () => number = Date.now,
  ) {
    collectDefaultMetrics({ register: registry });
    this.#httpRequests = this.counter({
      name: 'wb_http_requests_total',
      help: 'HTTP requests by method, route pattern and status',
      labelNames: ['method', 'route', 'status'],
    });
    this.#httpDuration = this.histogram({
      name: 'wb_http_request_duration_seconds',
      help: 'HTTP request duration by method and route pattern',
      labelNames: ['method', 'route'],
      buckets: HTTP_BUCKETS,
    });
    this.#jobs = this.counter({
      name: 'wb_jobs_total',
      help: 'Job deliveries by queue, kind and outcome (done, retry, dead)',
      labelNames: ['queue', 'kind', 'outcome'],
    });
    this.#onDeadFailed = this.counter({
      name: 'wb_job_on_dead_failed_total',
      help: 'Dead-lettered jobs whose onDead failed in the finish transaction and in every after-commit retry',
      labelNames: ['queue'],
    });
    this.#backpressure = this.counter({
      name: 'wb_queue_backpressure_total',
      help: 'Producer calls paused by QUEUE_DEPTH_PAUSE (assertCapacity threw RetryLaterError)',
      labelNames: ['producer'],
    });
    // (Rev 6, decision X6, Task 12a) DbService.withTenantRead's routing decisions.
    this.#dbReads = this.counter({
      name: 'wb_db_reads_total',
      help: 'withTenantRead routing decisions by target (replica, primary) and reason',
      labelNames: ['target', 'reason'],
    });
    this.#dbReadRetries = this.counter({
      name: 'wb_db_read_retries_total',
      help: 'withTenantRead reads that failed on a replica and retried once on the primary',
    });
    db.addMetricsSink({
      dbRead: (target, reason) => this.#dbReads.inc({ target, reason }),
      dbReadRetry: () => this.#dbReadRetries.inc(),
    });

    const router = this.replicaRouter;
    this.gauge({
      name: 'wb_db_replica_lag_seconds',
      help: 'Each replica\'s last measured lag in seconds (collected on scrape)',
      labelNames: ['replica'],
      collect() {
        this.reset();
        for (const r of router.status()) if (r.lagSeconds !== null) this.set({ replica: r.id }, r.lagSeconds);
      },
    });
    this.gauge({
      name: 'wb_db_replica_in_rotation',
      help: 'Whether each replica is currently eligible for reads (1) or out of rotation (0)',
      labelNames: ['replica'],
      collect() {
        this.reset();
        for (const r of router.status()) this.set({ replica: r.id }, r.inRotation ? 1 : 0);
      },
    });

    const metrics = this;
    this.gauge({
      name: 'wb_queue_depth',
      help: 'Live outbox messages (pending or dispatched) in each queue (collected on scrape)',
      labelNames: ['queue'],
      async collect() {
        this.reset();
        for (const [queue, n] of (await metrics.#dbGauges()).depths) this.set({ queue }, n);
      },
    });
    // (Rev 7 H8, Rev 7b F1) collected on scrape from queue_outbox
    this.gauge({
      name: 'wb_queue_paused_workspaces',
      help: 'Workspaces whose sampled queue depth (all queues) is above QUEUE_DEPTH_PAUSE, by queue they have messages on',
      labelNames: ['queue'],
      async collect() {
        this.reset();
        for (const [queue, n] of (await metrics.#dbGauges()).paused) this.set({ queue }, n);
      },
    });
    // (Track X Task 10) wb_cron_failures_total{job}, wb_break_glass_active
    registerPlatformCollectors(this, this.db, this.now);
  }

  /** One HTTP request (`route` is the pattern, e.g. `/v1/workspaces/:ws/me`, or `unmatched`). */
  httpRequest(method: string, route: string, status: number, seconds: number): void {
    this.#httpRequests.inc({ method, route, status: String(status) });
    this.#httpDuration.observe({ method, route }, seconds);
  }

  /** One job delivery's outcome (02 §3 HealthModule; the runner calls it). */
  jobOutcome(queue: string, kind: string, outcome: JobOutcome): void {
    this.#jobs.inc({ queue, kind, outcome });
  }

  /** A dead-lettered job whose onDead never succeeded (the finish transaction and every after-commit retry failed). */
  onDeadFailed(queue: string): void {
    this.#onDeadFailed.inc({ queue });
  }

  /** (Task 13e) one `assertCapacity` pause, by producer (`inflow`, `bulk`, `engine`, …). */
  backpressure(producer: string): void {
    this.#backpressure.inc({ producer });
  }

  /** Get-or-create a counter on the app registry. */
  counter<T extends string = string>(cfg: Omit<CounterConfiguration<T>, 'registers'>): Counter<T> {
    return this.#getOrCreate(cfg.name, Counter, () => new Counter<T>({ ...cfg, registers: [this.registry] }));
  }

  /** Get-or-create a gauge on the app registry (`collect`, if given, runs on every scrape). */
  gauge<T extends string = string>(cfg: Omit<GaugeConfiguration<T>, 'registers'>): Gauge<T> {
    return this.#getOrCreate(cfg.name, Gauge, () => new Gauge<T>({ ...cfg, registers: [this.registry] }));
  }

  /** Get-or-create a histogram on the app registry. */
  histogram<T extends string = string>(cfg: Omit<HistogramConfiguration<T>, 'registers'>): Histogram<T> {
    return this.#getOrCreate(cfg.name, Histogram, () => new Histogram<T>({ ...cfg, registers: [this.registry] }));
  }

  /** The Prometheus text exposition of every series (runs the gauges' collectors). */
  metrics(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  #getOrCreate<M extends Metric>(name: string, type: abstract new (...args: never[]) => M, create: () => M): M {
    const existing = this.registry.getSingleMetric(name);
    if (existing === undefined) return create();
    if (!(existing instanceof type)) throw new Error(`metric ${name} is already registered as another type`);
    return existing;
  }

  /** Drops the cached DB gauges so the next scrape re-reads them (tests; the cache is otherwise time-based). */
  invalidateDbGauges(): void {
    this.#dbSnapshot = null;
  }

  /** The cached DB gauges: refreshed when older than 5 s; concurrent scrapes await the same refresh. */
  async #dbGauges(): Promise<{ depths: [string, number][]; paused: [string, number][] }> {
    const snap = this.#dbSnapshot;
    if (snap && this.now() - snap.at < DB_GAUGE_TTL_MS) return snap;
    this.#dbRefresh ??= this.#refreshDbGauges().finally(() => {
      this.#dbRefresh = null;
    });
    await this.#dbRefresh;
    return this.#dbSnapshot ?? { depths: [], paused: [] };
  }

  async #refreshDbGauges(): Promise<void> {
    const [depths, paused] = await Promise.all([this.#queueDepths(), this.#pausedWorkspaces()]);
    // a failed part keeps its last values (never crashes the scrape, never hammers a struggling database)
    this.#dbSnapshot = { at: this.now(), depths: depths ?? this.#dbSnapshot?.depths ?? [], paused: paused ?? this.#dbSnapshot?.paused ?? [] };
  }

  async #queueDepths(): Promise<[string, number][] | null> {
    try {
      // live (pending or dispatched) outbox messages per queue, across workspaces (`private.queue_outbox_depths`)
      return await this.db.withQueue('metrics:queue-depth', async (tx) => {
        const r = await sql<{ queue: string; n: string }>`
          select queue, sum(depth)::text n from private.queue_outbox_depths() group by queue`.execute(tx);
        const counts = new Map(r.rows.map((row) => [row.queue, Number(row.n)]));
        return OUTBOX_QUEUES.map((queue) => [queue, counts.get(queue) ?? 0] as [string, number]);
      });
    } catch (err) {
      // a scrape never fails for one series
      this.#logger.warn(`wb_queue_depth: ${errorText(err)}`);
      return null;
    }
  }

  async #pausedWorkspaces(): Promise<[string, number][] | null> {
    try {
      return await this.db.withQueue('metrics:queue-paused', async (tx) => {
        const r = await sql<{ queue: string; workspaces: number }>`
          select queue, workspaces from private.queue_paused_workspaces(${this.config.queueDepthPause}::bigint)`.execute(tx);
        return r.rows.map((row) => [row.queue, Number(row.workspaces)] as [string, number]);
      });
    } catch (err) {
      this.#logger.warn(`wb_queue_paused_workspaces: ${errorText(err)}`);
      return null;
    }
  }
}
