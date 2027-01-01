import Link from "next/link";
import type { PlatformSignalDTO, QueueStatsDTO, SystemHealthDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { formatAge, formatCount } from "@/lib/format";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

const HEALTH_VARIANT = { ok: "secondary", degraded: "outline", down: "destructive" } as const;
const SEVERITY_VARIANT = { info: "secondary", warning: "outline", critical: "destructive" } as const;

export type OverviewData = {
  health: SystemHealthDTO;
  queues: QueueStatsDTO[];
  activeGrants: number;
};

function signalCount(signals: PlatformSignalDTO[], key: PlatformSignalDTO["key"]): number {
  return signals.find((s) => s.key === key)?.count ?? 0;
}

function Tile({ label, value, href, children }: { label: string; value: React.ReactNode; href?: string; children?: React.ReactNode }) {
  const body = (
    <div className="rounded-lg border bg-card p-3" data-slot="overview-tile">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {children}
    </div>
  );
  return href ? (
    <Link href={href} className="block rounded-lg outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring">
      {body}
    </Link>
  ) : (
    body
  );
}

/** Server-rendered overview: health, signals, queue depths and the counters of D8 (dead jobs, grants, purges, drift). */
export function OverviewTiles({ health, queues, activeGrants }: OverviewData) {
  const s = health.signals;
  return (
    <div className="grid gap-4 p-3 sm:p-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile label="Platform health" value={<Badge variant={HEALTH_VARIANT[health.status]}>{health.status}</Badge>} href="/system" />
        <Tile label="Dead jobs" value={formatCount(signalCount(s, "dead_jobs"))} href="/jobs/dlq" />
        <Tile label="Active break-glass grants" value={formatCount(activeGrants)} href="/access-grants" />
        <Tile label="Pending purges" value={formatCount(signalCount(s, "purge_pending"))} href="/workspaces?status=deleting" />
        <Tile label="Drifted workspaces" value={formatCount(signalCount(s, "db_role_drift"))} />
      </div>
      <section aria-label="Signals">
        <h2 className={cn(sectionTitleClass, "mb-2")}>Signals</h2>
        {s.length === 0 ? (
          <p className="text-sm text-muted-foreground">No signals. Nothing needs attention.</p>
        ) : (
          <ul className="grid gap-1.5">
            {s.map((x) => (
              <li key={x.key} className="flex items-center gap-2 text-sm">
                <Badge variant={SEVERITY_VARIANT[x.severity]}>{x.severity}</Badge>
                <Link href={x.link} className="inline-flex min-h-6 items-center hover:underline">
                  {x.message}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-label="Queue depths">
        <h2 className={cn(sectionTitleClass, "mb-2")}>Queue depths</h2>
        <Table scrollShadow containerProps={{ role: "region", tabIndex: 0, "aria-label": "Queue depths, scrollable" }}>
          <TableHeader>
            <TableRow>
              <TableHead>Queue</TableHead>
              <TableHead className="text-right">Depth</TableHead>
              <TableHead className="text-right">Oldest</TableHead>
              <TableHead className="text-right">Dead letters</TableHead>
              <TableHead className="text-right">Paused workspaces</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {queues.map((q) => (
              <TableRow key={q.queue}>
                <TableCell className="font-mono text-xs">{q.queue}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCount(q.depth)}</TableCell>
                <TableCell className="text-right">{formatAge(q.oldestAgeSeconds)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCount(q.dlqDepth)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCount(q.pausedWorkspaces)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
    </div>
  );
}
