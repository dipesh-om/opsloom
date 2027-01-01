"use client";

import * as React from "react";
import Link from "next/link";
import { PlatformMetricsDTOSchema, SystemHealthDTOSchema, type PlatformMetricsDTO, type SystemHealthDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatAge, formatCount, formatDateTime, formatRelative } from "@/lib/format";
import { createVisibleTicker } from "@/lib/refresh";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const HEALTH_REFRESH_MS = 15_000;

const HEALTH_VARIANT = { ok: "secondary", degraded: "outline", down: "destructive" } as const;
const SEVERITY_VARIANT = { info: "secondary", warning: "outline", critical: "destructive" } as const;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="grid gap-2">
      <h2 className={sectionTitleClass}>{title}</h2>
      {children}
    </section>
  );
}

/** Health detail. Refreshes every 15 s, and only while the tab is visible (it refreshes at once when the tab returns). */
export function HealthPanel({ initialHealth, initialMetrics }: { initialHealth: SystemHealthDTO; initialMetrics: PlatformMetricsDTO }) {
  const client = usePlatform();
  const [health, setHealth] = React.useState(initialHealth);
  const [metrics, setMetrics] = React.useState(initialMetrics);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    const tick = () => {
      Promise.all([client.get<unknown>("/v1/platform/system/health"), client.get<unknown>("/v1/platform/system/metrics")])
        .then(([h, m]) => {
          if (!alive) return;
          setHealth(SystemHealthDTOSchema.parse(h));
          setMetrics(PlatformMetricsDTOSchema.parse(m));
          setError(null);
        })
        .catch((e: unknown) => alive && setError(errorMessage(e)));
    };
    const ticker = createVisibleTicker({
      ms: HEALTH_REFRESH_MS,
      tick,
      isVisible: () => document.visibilityState === "visible",
      setInterval: (fn, ms) => window.setInterval(fn, ms),
      clearInterval: (h) => window.clearInterval(h as number),
    });
    document.addEventListener("visibilitychange", ticker.onVisibility);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", ticker.onVisibility);
      ticker.stop();
    };
  }, [client]);

  return (
    <div className="grid gap-6 p-3 sm:p-4" data-testid="health-panel">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={HEALTH_VARIANT[health.status]} data-status={health.status}>
          {health.status}
        </Badge>
        <span className="text-muted-foreground">Checked {formatRelative(health.checkedAt)}. Refreshes every 15 seconds while this tab is visible.</span>
        {error && (
          <span role="alert" className="text-destructive">
            {error}
          </span>
        )}
      </div>

      <Section title="Signals">
        {health.signals.length === 0 ? (
          <p className="text-sm text-muted-foreground">No signals. Nothing needs attention.</p>
        ) : (
          <ul className="grid gap-1.5">
            {health.signals.map((s) => (
              <li key={s.key} className="flex items-center gap-2 text-sm">
                <Badge variant={SEVERITY_VARIANT[s.severity]}>{s.severity}</Badge>
                <Link href={s.link} className="inline-flex min-h-6 items-center hover:underline">
                  {s.message}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Database">
        <p className="text-sm">
          Primary <Badge variant={health.db.primary === "ok" ? "secondary" : "destructive"}>{health.db.primary}</Badge>
          <span className="ml-2 text-muted-foreground">{formatCount(health.db.latencyMs)} ms</span>
        </p>
        {health.db.replicas.length === 0 ? (
          <p className="text-sm text-muted-foreground">No replicas configured.</p>
        ) : (
          <Table scrollShadow aria-label="Replicas" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Replicas, scrollable" }}>
            <TableHeader>
              <TableRow>
                <TableHead>Replica</TableHead>
                <TableHead>In rotation</TableHead>
                <TableHead className="text-right">Lag</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {health.db.replicas.map((r) => (
                <TableRow key={r.name}>
                  <TableCell className="font-mono text-xs">{r.name}</TableCell>
                  <TableCell>{r.inRotation ? "yes" : "no"}</TableCell>
                  <TableCell className="text-right">{formatAge(r.lagSeconds)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <Section title="Workers">
        <p className="text-sm">
          {formatCount(health.workers.holders)} lease holders, {formatCount(health.workers.leases)} leases.
        </p>
      </Section>

      <Section title="Scheduled jobs">
        <Table scrollShadow aria-label="Cron jobs" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Cron jobs, scrollable" }}>
          <TableHeader>
            <TableRow>
              <TableHead>Job</TableHead>
              <TableHead>Last run</TableHead>
              <TableHead>Result</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {health.cron.map((c) => (
              <TableRow key={c.job}>
                <TableCell className="font-mono text-xs">{c.job}</TableCell>
                <TableCell>{formatDateTime(c.lastRunAt)}</TableCell>
                <TableCell>{c.lastStatus ? <Badge variant={c.lastStatus === "failed" ? "destructive" : "secondary"}>{c.lastStatus}</Badge> : "-"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>

      <Section title="Metrics snapshot">
        <dl className="grid grid-cols-2 gap-3 text-sm lg:grid-cols-6">
          <Metric label="Requests / min" value={formatCount(metrics.http.requestsPerMinute)} />
          <Metric label="5xx rate" value={`${(metrics.http.errorRate5xx * 100).toFixed(2)}%`} />
          <Metric label="p95 latency" value={`${formatCount(metrics.http.p95Ms)} ms`} />
          <Metric label="Jobs done / min" value={formatCount(metrics.jobs.donePerMinute)} />
          <Metric label="Retries / min" value={formatCount(metrics.jobs.retriesPerMinute)} />
          <Metric label="Dead (last hour)" value={formatCount(metrics.jobs.deadLastHour)} />
        </dl>
        <p className="text-xs text-muted-foreground">Sampled {formatDateTime(metrics.at)}.</p>
      </Section>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-card p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
