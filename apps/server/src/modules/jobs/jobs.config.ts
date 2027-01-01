import { DLQ_OF, QUEUE_OF_KIND } from './queues';

/** Injection token of the job framework's settings (Track N Task 4). Tests override the provider. */
export const JOBS_CONFIG = Symbol('JOBS_CONFIG');

export interface JobsConfig {
  /** kind → queue name; defaults to `QUEUE_OF_KIND` (tests may add kinds of their own). */
  routes: Record<string, string>;
  /** queue → dead-letter queue; defaults to `DLQ_OF`. */
  dlqOf: Record<string, string>;
  /** Visibility timeout of a claimed message. */
  visibilityTimeoutSeconds: number;
  /** Failures before a message without a `jobs` row is dead-lettered (Rev 7 H7: 10, was 5; Task 13c). */
  maxAttempts: number;
  /** Default concurrent messages per (workspace, queue) across workers (`@QueueConsumer` may override). */
  perWorkspaceConcurrency: number;
  /**
   * Cluster overrides of the concurrency (env `JOBS_PER_WORKSPACE_CONCURRENCY`, a JSON object). The only allowed keys are
   * `default` (the fallback for consumers that declare none), a queue name, or `<queue>/<kind>` of a registered consumer
   * (checked at startup: an unknown key refuses to boot). Precedence: `<queue>/<kind>` (explicit, may raise), then `<queue>`
   * (sets a consumer that declares no value, only lowers one that does), then the consumer's `@QueueConsumer` value, then `default`.
   */
  perWorkspaceConcurrencyOverrides: Record<string, number>;
  /** Messages one worker process handles at once, across queues. */
  maxInFlight: number;
  /**
   * (Rev 7b F8, Task 13d) env `MAX_JOB_AGE`: a ledger job older than this (from `jobs.created_at`) that would be paused,
   * retried or breaker-blocked goes dead with `dead_reason = 'max_age'` instead.
   */
  maxJobAgeSeconds: number;
  /**
   * (Rev 7 H8, Task 13e) env `QUEUE_DEPTH_PAUSE`: `JobsService.assertCapacity` pauses a producer while the workspace's
   * live outbox depth (all queues) is above this.
   */
  queueDepthPause: number;
}

export const DEFAULT_JOBS_CONFIG: Readonly<JobsConfig> = Object.freeze({
  routes: { ...QUEUE_OF_KIND },
  dlqOf: { ...DLQ_OF },
  visibilityTimeoutSeconds: 60,
  maxAttempts: 10,
  perWorkspaceConcurrency: 2,
  perWorkspaceConcurrencyOverrides: {},
  maxInFlight: 10,
  maxJobAgeSeconds: 86_400,
  queueDepthPause: 100_000,
});

/** Parses `JOBS_PER_WORKSPACE_CONCURRENCY`: a JSON object of positive integers; the keys are checked against the consumers at boot. */
export function parseConcurrencyOverrides(raw: string | undefined): Record<string, number> {
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('JOBS_PER_WORKSPACE_CONCURRENCY must be a JSON object');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('JOBS_PER_WORKSPACE_CONCURRENCY must be a JSON object');
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!/^(default|[a-z][a-z0-9_]{1,40}(\/[A-Za-z0-9_.:-]{1,80})?)$/.test(k)) throw new Error(`JOBS_PER_WORKSPACE_CONCURRENCY: invalid key ${JSON.stringify(k)}`);
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 1_000) throw new Error(`JOBS_PER_WORKSPACE_CONCURRENCY: ${k} must be an integer from 1 to 1000`);
    out[k] = v as number;
  }
  return out;
}

/** `JOBS_CONFIG` of the running app: the defaults plus the env-driven settings. */
export function jobsConfigFromEnv(env: { MAX_JOB_AGE: number; QUEUE_DEPTH_PAUSE: number; JOBS_PER_WORKSPACE_CONCURRENCY?: Record<string, number> }): JobsConfig {
  const overrides = env.JOBS_PER_WORKSPACE_CONCURRENCY ?? {};
  return {
    ...DEFAULT_JOBS_CONFIG,
    perWorkspaceConcurrency: overrides.default ?? DEFAULT_JOBS_CONFIG.perWorkspaceConcurrency,
    perWorkspaceConcurrencyOverrides: overrides,
    maxJobAgeSeconds: env.MAX_JOB_AGE,
    queueDepthPause: env.QUEUE_DEPTH_PAUSE,
  };
}
