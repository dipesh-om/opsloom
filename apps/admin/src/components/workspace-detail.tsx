"use client";

import * as React from "react";
import Link from "next/link";
import { PlatformJobDTOSchema, type PlatformMeDTO, type PlatformWorkspaceDetailDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { Button } from "@wb/ui/components/button";
import { CopyButton } from "@wb/ui/blocks/copy-button";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { KeyValue } from "@wb/ui/blocks/key-value";
import { workspaceActions } from "@/lib/actions";
import { errorMessage } from "@/lib/errors";
import { formatCount, formatDateTime, formatRelative, formatUsage } from "@/lib/format";
import { usePagedList } from "@/lib/paged";
import { UsagePanel } from "./usage-panel";
import { QuotasForm } from "./quotas-form";
import { StatusBadge } from "./status-badge";
import { WorkspaceActions } from "./workspace-actions";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

/** The default inactive tab colour (60% foreground on the muted list) misses 4.5:1 contrast. */
const TAB_CLASS = "text-foreground";

export function WorkspaceDetail({ me, ws }: { me: PlatformMeDTO; ws: PlatformWorkspaceDetailDTO }) {
  const [tab, setTab] = React.useState("overview");
  const canEditQuotas = workspaceActions(me, ws).includes("quotas");
  return (
    <div className="grid gap-4 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">{ws.name}</h2>
          <StatusBadge status={ws.status} />
        </div>
        <WorkspaceActions me={me} ws={ws} onOpenQuotas={() => setTab("quotas")} />
      </div>
      {ws.statusReason && ws.status !== "active" && (
        <p className="text-sm text-muted-foreground">
          {ws.status === "deleting" && ws.purgeAfter ? `Purge after ${formatDateTime(ws.purgeAfter)}. ` : ""}
          Reason: {ws.statusReason}
        </p>
      )}
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="overview" className={TAB_CLASS}>Overview</TabsTrigger>
          <TabsTrigger value="quotas" className={TAB_CLASS}>Quotas</TabsTrigger>
          <TabsTrigger value="grants" className={TAB_CLASS}>Access grants</TabsTrigger>
          <TabsTrigger value="usage" className={TAB_CLASS}>Usage</TabsTrigger>
          <TabsTrigger value="jobs" className={TAB_CLASS}>Jobs</TabsTrigger>
        </TabsList>
        <TabsContent value="overview">
          <OverviewTab ws={ws} />
        </TabsContent>
        <TabsContent value="quotas">
          <QuotasForm ws={ws} canEdit={canEditQuotas} />
        </TabsContent>
        <TabsContent value="grants">
          <GrantsTab ws={ws} />
        </TabsContent>
        <TabsContent value="usage">{tab === "usage" && <UsagePanel ws={ws} />}</TabsContent>
        <TabsContent value="jobs">{tab === "jobs" && <JobsTab ws={ws} />}</TabsContent>
      </Tabs>
    </div>
  );
}

function OverviewTab({ ws }: { ws: PlatformWorkspaceDetailDTO }) {
  const c = ws.counts;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <KeyValue
        labelWidth="9rem"
        items={[
          {
            label: "Workspace key",
            value: ws.key ? (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <code data-testid="workspace-key" className="font-mono text-sm">
                    {ws.key}
                  </code>
                  <CopyButton text={ws.key} size="icon-xs" variant="ghost" title="Copy workspace key" />
                </div>
                <span className="text-xs text-muted-foreground">{'Database schema `data_<key>`; never changes'}</span>
              </div>
            ) : null,
          },
          { label: "Slug", value: <code className="font-mono text-sm">{ws.slug}</code> },
          { label: "Id", value: <code className="font-mono text-xs">{ws.id}</code> },
          { label: "Status", value: <StatusBadge status={ws.status} /> },
          { label: "Owner", value: ws.ownerEmail },
          { label: "Created", value: formatDateTime(ws.createdAt) },
          { label: "Status changed", value: formatDateTime(ws.statusChangedAt) },
          { label: "Queue depth", value: formatCount(ws.queueDepth) },
          { label: "Rows today", value: formatUsage(ws.usage.rowsToday, ws.quotas.rowsPerDay) },
          { label: "Runs last hour", value: formatUsage(ws.usage.runsLastHour, ws.quotas.runsPerHour) },
          { label: "Syncs", value: formatUsage(ws.usage.syncs, ws.quotas.maxSyncs) },
          ...(ws.dbRole ? [{ label: "DB role", value: `${ws.dbRole.roleName} (${ws.dbRole.status})` }] : []),
        ]}
      />
      <div className="grid content-start gap-6">
        <KeyValue
          labelWidth="9rem"
          items={[
            { label: "Owners", value: formatCount(c.owners) },
            { label: "Admins", value: formatCount(c.admins) },
            { label: "Members", value: `${formatCount(c.members)} (${formatCount(c.suspendedMembers)} suspended)` },
            { label: "Modules", value: formatCount(c.modules) },
            { label: "Tables", value: formatCount(c.tables) },
            { label: "Estimated rows", value: formatCount(c.estimatedRows) },
            { label: "Workflows", value: formatCount(c.workflows) },
            { label: "Syncs", value: formatCount(c.syncs) },
          ]}
        />
        <section aria-label="Recent platform actions">
          <h2 className={cn(sectionTitleClass, "mb-2")}>Recent platform actions</h2>
          {ws.recentActions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No platform actions on this workspace yet.</p>
          ) : (
            <ul className="grid gap-1.5 text-sm">
              {ws.recentActions.map((a) => (
                <li key={a.id} className="flex flex-wrap items-baseline gap-x-2">
                  <code className="font-mono text-xs">{a.action}</code>
                  <span className="text-muted-foreground">
                    {a.actorEmail ?? "system"}, {formatRelative(a.createdAt)}
                  </span>
                  {a.reason && <span className="basis-full text-muted-foreground">{a.reason}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function GrantsTab({ ws }: { ws: PlatformWorkspaceDetailDTO }) {
  if (ws.activeGrants.length === 0)
    return <EmptyState title="No active break-glass grants" description="Grants that are live on this workspace show here." />;
  return (
    <div className="grid gap-2">
      <Table scrollShadow containerProps={{ role: "region", tabIndex: 0, "aria-label": "Break-glass grants, scrollable" }}>
        <TableHeader>
          <TableRow>
            <TableHead>Holder</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead>Expires</TableHead>
            <TableHead>Hidden columns</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {ws.activeGrants.map((g) => (
            <TableRow key={g.id}>
              <TableCell>{g.userEmail}</TableCell>
              <TableCell className="max-w-xs whitespace-normal">{g.reason}</TableCell>
              <TableCell>{formatDateTime(g.expiresAt)}</TableCell>
              <TableCell>
                <Badge variant="outline">{g.includeHidden}</Badge>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <Button asChild variant="link" size="sm" className="justify-self-start">
        <Link href="/access-grants">All grants</Link>
      </Button>
    </div>
  );
}

function JobsTab({ ws }: { ws: PlatformWorkspaceDetailDTO }) {
  const list = usePagedList("/v1/platform/jobs", { workspace: ws.id }, PlatformJobDTOSchema, 25);
  if (list.error) return <p role="alert" className="text-sm text-destructive">{errorMessage(list.error)}</p>;
  if (!list.loading && list.items.length === 0) return <EmptyState title="No jobs" description="This workspace has no jobs." />;
  return (
    <div className="grid gap-2">
      <Table scrollShadow containerProps={{ role: "region", tabIndex: 0, "aria-label": "Workspace jobs, scrollable" }}>
        <TableHeader>
          <TableRow>
            <TableHead>Kind</TableHead>
            <TableHead>Queue</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Attempts</TableHead>
            <TableHead>Error</TableHead>
            <TableHead>Updated</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {list.items.map((j) => (
            <TableRow key={j.id}>
              <TableCell className="font-mono text-xs">{j.kind}</TableCell>
              <TableCell>{j.queue}</TableCell>
              <TableCell>{j.status}</TableCell>
              <TableCell>
                {j.attempts}/{j.maxAttempts}
              </TableCell>
              <TableCell>{j.errorCode ?? "-"}</TableCell>
              <TableCell>{formatRelative(j.updatedAt)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {list.hasMore && (
        <Button variant="outline" size="sm" className="justify-self-start" onClick={list.loadMore} disabled={list.loadingMore}>
          {list.loadingMore ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}
