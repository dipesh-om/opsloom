"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { WorkspaceUsageDTOSchema, type PlatformWorkspaceDetailDTO } from "@wb/types";
import { LineChart } from "@wb/ui/blocks/charts";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatUsage } from "@/lib/format";
import { chartRows, dayPoints, hourPoints, overQuota, peakSummary, type UsagePoint } from "@/lib/usage";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

function Panel({ title, testId, unit, noun, points }: { title: string; testId: string; unit: string; noun: string; points: UsagePoint[] }) {
  const hasQuota = points.some((p) => p.quota !== undefined);
  const series = hasQuota ? [unit, "Quota"] : [unit];
  const over = overQuota(points);
  return (
    <section aria-label={title} data-testid={testId} className="grid gap-2">
      <h3 className={cn(sectionTitleClass)}>{title}</h3>
      <LineChart data={chartRows(points, unit)} xKey="label" series={series} ariaLabel={`${title}: ${unit.toLowerCase()} per bucket${hasQuota ? " against the quota" : ""}`} />
      <p className="text-sm text-muted-foreground" data-testid={`${testId}-summary`}>
        {peakSummary(points, noun)}
        {over > 0 ? ` ${over} bucket${over === 1 ? "" : "s"} went over the quota.` : ""}
      </p>
    </section>
  );
}

/** Last 30 days of usage for one workspace, from `inflow_usage` and `inflow_runs`, against its quotas. */
export function UsagePanel({ ws }: { ws: PlatformWorkspaceDetailDTO }) {
  const client = usePlatform();
  const q = useQuery({
    queryKey: ["platform", "usage", ws.id],
    queryFn: async () => WorkspaceUsageDTOSchema.parse(await client.get<unknown>(`/v1/platform/workspaces/${ws.id}/usage`)),
  });
  if (q.error) return <p role="alert" className="text-sm text-destructive">{errorMessage(q.error)}</p>;
  if (q.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;
  const u = q.data;
  return (
    <div className="grid gap-6 pt-3">
      <p className="text-sm" data-testid="usage-syncs">
        Syncs configured: <span className="font-medium tabular-nums">{u.quotas.maxSyncs > 0 ? formatUsage(u.syncs, u.quotas.maxSyncs) : `${u.syncs} (no limit)`}</span>
        <span className="text-muted-foreground"> (current count; syncs keep no history)</span>
      </p>
      <Panel title="Rows per day (30 days)" testId="usage-rows" unit="Rows" noun="rows" points={dayPoints(u)} />
      <Panel title="Runs per hour (30 days)" testId="usage-runs" unit="Runs" noun="runs" points={hourPoints(u)} />
    </div>
  );
}
