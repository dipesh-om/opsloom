"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { QueueWorkspaceDepthDTOSchema, type QueueName, type QueueStatsDTO } from "@wb/types";
import { z } from "zod";
import { Button } from "@wb/ui/components/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatAge, formatCount, formatDateTime } from "@/lib/format";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

const DLQ: readonly QueueName[] = ["wb_dlq", "inflow_dlq"];

/** Queue depths plus, for the selected work queue, the top workspaces by sampled depth. */
export function QueueTable({ queues }: { queues: QueueStatsDTO[] }) {
  const client = usePlatform();
  const [selected, setSelected] = React.useState<QueueName | null>(null);
  const depths = useQuery({
    queryKey: ["platform", "queue-workspaces", selected],
    enabled: selected !== null,
    queryFn: async () =>
      z.array(QueueWorkspaceDepthDTOSchema).parse(await client.get<unknown>(`/v1/platform/queues/${selected}/workspaces`, { limit: 10 })),
  });

  return (
    <div className="grid gap-4">
      <Table scrollShadow aria-label="Queues" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Queues, scrollable" }}>
        <TableHeader>
          <TableRow>
            <TableHead>Queue</TableHead>
            <TableHead className="text-right">Depth</TableHead>
            <TableHead className="text-right">Oldest</TableHead>
            <TableHead className="text-right">Dead letters</TableHead>
            <TableHead className="text-right">Paused workspaces</TableHead>
            <TableHead className="text-right">Top workspaces</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {queues.map((q) => (
            <TableRow key={q.queue} data-testid={`queue-${q.queue}`} data-state={selected === q.queue ? "selected" : undefined}>
              <TableCell className="font-mono text-xs">{q.queue}</TableCell>
              <TableCell className="text-right tabular-nums">{formatCount(q.depth)}</TableCell>
              <TableCell className="text-right">{formatAge(q.oldestAgeSeconds)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatCount(q.dlqDepth)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatCount(q.pausedWorkspaces)}</TableCell>
              <TableCell className="text-right">
                {DLQ.includes(q.queue) ? (
                  "-"
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-pressed={selected === q.queue}
                    onClick={() => setSelected(selected === q.queue ? null : q.queue)}
                  >
                    {selected === q.queue ? "Hide" : "Show"}
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {selected && (
        <section aria-label={`Top workspaces in ${selected}`}>
          <h2 className={cn(sectionTitleClass, "mb-2")}>
            Top workspaces in <span className="font-mono">{selected}</span>
          </h2>
          {depths.error ? (
            <p role="alert" className="text-sm text-destructive">{errorMessage(depths.error)}</p>
          ) : depths.isPending ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : depths.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">No workspace has queued work here.</p>
          ) : (
            <Table scrollShadow containerProps={{ role: "region", tabIndex: 0, "aria-label": "Queue depth by workspace, scrollable" }}>
              <TableHeader>
                <TableRow>
                  <TableHead>Workspace</TableHead>
                  <TableHead className="text-right">Depth</TableHead>
                  <TableHead>Sampled</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {depths.data.map((d) => (
                  <TableRow key={d.workspaceId}>
                    <TableCell className="font-mono text-xs">{d.workspaceSlug}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(d.depth)}</TableCell>
                    <TableCell>{formatDateTime(d.sampledAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </section>
      )}
    </div>
  );
}
