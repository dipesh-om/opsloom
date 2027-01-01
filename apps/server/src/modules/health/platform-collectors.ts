import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { DbService } from '../../db/db.service';
import type { MetricsService } from './metrics.service';

/** How long the scrape-time read of the scheduler and grants is reused (`/metrics` is public). */
const TTL_MS = 5_000;

interface Row {
  kind: string;
  job: string;
  n: string;
}

/**
 * (Track X Task 10, D6) Two series for the platform alert rules, collected on scrape through `private.platform_scrape_stats()`
 * (the `wb_service` session only; aggregate, no workspace label): `wb_cron_failures_total{job}` (failed `cron.job_run_details`
 * runs of each `wb_*` job; the counter grows by the failures seen since the previous read, and a restart starts from the
 * current count) and `wb_break_glass_active` (live break-glass grants; a count, never who or where). A failed read keeps the
 * last values and never fails the scrape.
 */
export function registerPlatformCollectors(metrics: MetricsService, db: DbService, now: () => number = Date.now): void {
  const logger = new Logger('PlatformCollectors');
  let snap: { at: number; failed: Map<string, number>; breakGlass: number; dbRoleDrift: number; configDrift: number } | null = null;
  let refresh: Promise<void> | null = null;

  const read = async (): Promise<void> => {
    try {
      const rows = await db.withQueue('metrics:platform', async (tx) => {
        // the scrape is public: a slow cron-history scan must be cancelled, not just awaited
        await sql`select set_config('statement_timeout', '3000ms', true)`.execute(tx);
        return (await sql<Row>`select kind, job, n::text from private.platform_scrape_stats()`.execute(tx)).rows;
      });
      snap = {
        at: now(),
        failed: new Map(rows.filter((r) => r.kind === 'cron_failed').map((r) => [r.job, Number(r.n)])),
        breakGlass: Number(rows.find((r) => r.kind === 'break_glass_active')?.n ?? 0),
        dbRoleDrift: Number(rows.find((r) => r.kind === 'db_role_drift')?.n ?? 0),
        configDrift: Number(rows.find((r) => r.kind === 'config_drift')?.n ?? 0),
      };
    } catch (err) {
      // keep the stale values but back off for the TTL: sequential scrapes must not each retry a failing read
      snap = { at: now(), failed: snap?.failed ?? new Map(), breakGlass: snap?.breakGlass ?? 0, dbRoleDrift: snap?.dbRoleDrift ?? 0, configDrift: snap?.configDrift ?? 0 };
      logger.warn(`platform series: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const current = async (): Promise<NonNullable<typeof snap>> => {
    if (!snap || now() - snap.at >= TTL_MS) {
      refresh ??= read().finally(() => {
        refresh = null;
      });
      await refresh;
    }
    return snap ?? { at: 0, failed: new Map(), breakGlass: 0, dbRoleDrift: 0, configDrift: 0 };
  };

  const seen = new Map<string, number>();
  metrics.counter({
    name: 'wb_cron_failures_total',
    help: 'Failed runs of the scheduler\'s wb_* jobs by job name (grows by the failures seen since the previous scrape)',
    labelNames: ['job'],
    async collect() {
      for (const [job, n] of (await current()).failed) {
        const before = seen.get(job);
        seen.set(job, n);
        this.inc({ job }, before === undefined ? 0 : Math.max(n - before, 0));
      }
    },
  });
  metrics.gauge({
    name: 'wb_break_glass_active',
    help: 'Live break-glass access grants across the platform (a count; no workspace label)',
    async collect() {
      this.set((await current()).breakGlass);
    },
  });
  metrics.gauge({
    name: 'wb_db_role_drift_workspaces',
    help: 'Workspaces whose last database-role check found drift, a missing role or an error (a count; no workspace label)',
    async collect() {
      this.set((await current()).dbRoleDrift);
    },
  });
  metrics.gauge({
    name: 'wb_config_drift_workspaces',
    help: 'Locked workspaces whose last config drift check found an object edited outside a deploy (a count; no workspace label)',
    async collect() {
      this.set((await current()).configDrift);
    },
  });
}
