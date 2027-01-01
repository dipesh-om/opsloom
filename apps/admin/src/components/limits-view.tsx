"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { PlatformLimitsDTOSchema, WorkspaceLimitsDTOSchema } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatAge, formatCount, formatDateTime } from "@/lib/format";
import { fillTone, isWorkspaceId, kindPrefix, overrideRows, scopeLabel } from "@/lib/limits";

const REFRESH_MS = 15_000;

function Section({ title, note, children }: { title: string; note?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="grid gap-2">
      <h2 className={sectionTitleClass}>{title}</h2>
      {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
      {children}
    </section>
  );
}

const scroll = (label: string) => ({ role: "region" as const, tabIndex: 0, "aria-label": `${label}, scrollable` });

/** Read-only view of the limits the API enforces, the newest 429s, and the buckets of one workspace. Nothing here edits a limit. */
export function LimitsView() {
  const client = usePlatform();
  const [workspace, setWorkspace] = React.useState("");
  const id = workspace.trim();

  const overview = useQuery({
    queryKey: ["platform", "/v1/platform/limits"],
    refetchInterval: REFRESH_MS,
    queryFn: async () => PlatformLimitsDTOSchema.parse(await client.get<unknown>("/v1/platform/limits")),
  });
  const buckets = useQuery({
    queryKey: ["platform", "/v1/platform/limits/workspaces", id],
    enabled: isWorkspaceId(id),
    refetchInterval: REFRESH_MS,
    queryFn: async () => WorkspaceLimitsDTOSchema.parse(await client.get<unknown>(`/v1/platform/limits/workspaces/${id}`)),
  });
  const d = overview.data;

  return (
    <div className="grid gap-6 p-3 sm:p-4">
      {overview.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(overview.error)}</p> : null}
      {overview.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading limits…</p> : null}
      {d && (
        <>
          <Section title="Rate limits" note="Token buckets, refilled continuously. A request that finds a bucket empty gets 429 with Retry-After. Set in code; this page only shows them.">
            <Table scrollShadow aria-label="Rate limits" containerProps={scroll("Rate limits")}>
              <TableHeader>
                <TableRow>
                  <TableHead>Applies to</TableHead>
                  <TableHead className="text-right">Capacity</TableHead>
                  <TableHead className="text-right">Refill per minute</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.rateLimits.map((r) => (
                  <TableRow key={r.bucket} data-testid={`limit-${r.bucket}`}>
                    <TableCell>{scopeLabel(r.scope)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(r.capacity)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(r.refillPerMinute)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Section>

          <Section
            title="Job limits"
            note={
              <>
                From the API settings. Current queue depth per queue and workspace is on the <Link className="underline underline-offset-2" href="/jobs">Jobs</Link> page.
              </>
            }
          >
            <Table scrollShadow aria-label="Job limits" containerProps={scroll("Job limits")}>
              <TableHeader>
                <TableRow>
                  <TableHead>Setting</TableHead>
                  <TableHead className="text-right">Value</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow data-testid="job-limit-concurrency">
                  <TableCell className="whitespace-normal">Concurrent messages per workspace and queue (default)</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCount(d.jobs.perWorkspaceConcurrency)}</TableCell>
                </TableRow>
                {overrideRows(d.jobs.perWorkspaceConcurrencyOverrides).map((o) => (
                  <TableRow key={o.key}>
                    <TableCell className="whitespace-normal">
                      Override <span className="font-mono text-xs">{o.key}</span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(o.value)}</TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell className="whitespace-normal">Messages one worker handles at once</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCount(d.jobs.maxInFlight)}</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="whitespace-normal">Longest a job may wait before it is dead-lettered</TableCell>
                  <TableCell className="text-right tabular-nums">{formatAge(d.jobs.maxJobAgeSeconds)}</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="whitespace-normal">Queued messages per workspace above which producers pause</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCount(d.jobs.queueDepthPause)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </Section>

          <Section
            title="Recent 429s"
            note={`Answered by this API instance since ${formatDateTime(d.recentRateLimited.since)} (kept in memory, newest ${d.recentRateLimited.capacity}, lost on restart). Refreshes every 15 seconds.`}
          >
            {d.recentRateLimited.items.length === 0 ? (
              <EmptyState title="No 429s" description="This instance has not rate-limited a request since it started." />
            ) : (
              <Table scrollShadow aria-label="Recent 429s" containerProps={scroll("Recent 429s")}>
                <TableHeader>
                  <TableRow>
                    <TableHead>When and workspace</TableHead>
                    <TableHead>Bucket and retry</TableHead>
                    <TableHead className="text-right">Buckets</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {d.recentRateLimited.items.map((e, i) => (
                    <TableRow key={`${e.at}-${i}`} data-testid="recent-429">
                      <TableCell className="whitespace-normal">
                        <div>{formatDateTime(e.at)}</div>
                        <div className="font-mono text-xs break-all text-muted-foreground">{e.workspaceId}</div>
                      </TableCell>
                      <TableCell className="whitespace-normal">
                        <div>
                          {kindPrefix(e.kind)}
                          <span className="font-mono text-xs">{e.label}</span>
                        </div>
                        <div className="text-xs text-muted-foreground">Retry after {e.retryAfterSeconds}s</div>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button variant="ghost" size="sm" aria-label={`Show buckets of ${e.workspaceId}`} onClick={() => setWorkspace(e.workspaceId)}>
                          Show
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>
        </>
      )}

      <Section title="Workspace buckets" note="The buckets a workspace touched in the last day, lowest fill first. Ids of users and API keys are cut to their last six characters.">
        <div className="max-w-md">
          <Field label="Workspace id" htmlFor="limits-workspace" help="Paste a workspace id, or use Show on a 429 above.">
            <Input id="limits-workspace" className="font-mono text-xs" autoComplete="off" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
          </Field>
        </div>
        {id !== "" && !isWorkspaceId(id) ? <p className="text-sm text-muted-foreground">Enter the full workspace id.</p> : null}
        {buckets.isFetching && !buckets.data ? <p role="status" className="text-sm text-muted-foreground">Loading buckets…</p> : null}
        {buckets.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(buckets.error)}</p> : null}
        {buckets.data && buckets.data.buckets.length === 0 ? <EmptyState title="No buckets" description="This workspace has no bucket activity in the last day." /> : null}
        {buckets.data && buckets.data.buckets.length > 0 ? (
          <Table scrollShadow aria-label="Workspace buckets" containerProps={scroll("Workspace buckets")}>
            <TableHeader>
              <TableRow>
                <TableHead>Bucket and last update</TableHead>
                <TableHead>Fill</TableHead>
                <TableHead className="text-right">Tokens</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {buckets.data.buckets.map((b, i) => (
                <TableRow key={`${b.label}-${i}`} data-testid="bucket-row">
                  <TableCell className="whitespace-normal">
                    <div>
                      {kindPrefix(b.kind)}
                      <span className="font-mono text-xs">{b.label}</span>
                    </div>
                    <div className="text-xs text-muted-foreground">{formatDateTime(b.updatedAt)}</div>
                  </TableCell>
                  <TableCell>
                    {b.fillPercent === null ? (
                      <span className="text-muted-foreground">n/a</span>
                    ) : (
                      <StatusBadge tone={fillTone(b.fillPercent)} data-fill={b.fillPercent}>
                        {b.fillPercent}%
                      </StatusBadge>
                    )}
                  </TableCell>
                  <TableCell className="text-right whitespace-normal tabular-nums">
                    {b.capacity === null ? (
                      <>
                        {b.tokens}
                        <div className="text-xs text-muted-foreground">at last update, capacity set in code</div>
                      </>
                    ) : (
                      <>
                        {b.tokens} of {formatCount(b.capacity)}
                        <div className="text-xs text-muted-foreground">now</div>
                      </>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
      </Section>
    </div>
  );
}
