"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ExternalLinkIcon, FlaskConicalIcon, Loader2Icon, PlayCircleIcon, RotateCcwIcon, XCircleIcon, ZapIcon } from "lucide-react";
import { isUuid, type CancelRunRequest, type EventDTO, type JobDTO, type RunDTO, type RunJobDTO, type RunDetailDTO, type WorkflowDTO, type WorkflowGraphDTO } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { KeyValue } from "@wb/ui/blocks/key-value";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Textarea } from "@wb/ui/components/textarea";
import { describeError, asPlatformError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useRunsRealtime } from "@/lib/use-runs-realtime";
import { useWorkspace } from "@/lib/workspace";
import { FlowCanvas } from "@/components/workflow/flow-canvas";
import { ledgerSearch } from "@/components/events/ledger-filters";
import { canRetryJob, retryHint } from "@/components/events/job-retry";
import { DryRunPanel, type DryRunInitial } from "@/components/workflow/dry-run-panel";
import { cancelBody, canCancelRun } from "./cancel";
import { describeLineage, startedByLabel } from "./lineage";
import { opsRecordUrl, opsRunUrl } from "./ops-link";
import { ReadOnlyJson } from "./read-only-json";
import { RelTime } from "./rel-time";
import { graphCandidates, graphCaption, neededKeys, pickGraph } from "./run-graph";
import { connectorLine, jobOrigin, replayHint } from "./job-view";
import { JobStatusBadge, RunStatusBadge } from "./status-badge";
import { STAGE_LABEL, buildTimeline, runOverlay, type TimelineEntry } from "./timeline";
import { useMemberNames } from "./use-run-data";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { eyebrowClass } from "@wb/ui/lib/typography";

// Gap (02): workflows have no delete or archive endpoint, and RunSummaryDTO has no versionId (see run-graph.ts).
const noop = async () => {};
const none = () => {};

export function RunView({ runId }: { runId: string }) {
  const platform = usePlatform();
  const { wsId, base, me, can } = useWorkspace();
  const router = useRouter();
  const live = useRunsRealtime();
  const members = useMemberNames();
  const validId = isUuid(runId);
  const runQ = useQuery({
    queryKey: qk.run(runId),
    enabled: validId,
    retry: false,
    queryFn: () => platform.get<RunDetailDTO>(`/v1/runs/${runId}`),
  });
  const run = runQ.data;

  // The version a run started on is not in the DTOs: draw the first candidate graph that has the run's states.
  const workflow = useQuery({ queryKey: qk.workflow(run?.workflowId ?? ""), enabled: !!run, retry: false, queryFn: () => platform.get<WorkflowDTO>(`/v1/workflows/${run!.workflowId}`) });
  const candidates = React.useMemo(() => graphCandidates(workflow.data?.versions ?? []), [workflow.data]);
  const graphQs = useQueries({
    queries: candidates.map((v) => ({ queryKey: qk.graph(v.id), retry: false, queryFn: () => platform.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v.id}`) })),
    // Structurally shared: the same data gives the same array, so the memo below only re-runs on a real change.
    combine: (results) => ({ graphs: results.flatMap((r) => (r.data ? [r.data] : [])), pending: results.some((r) => r.isPending) }),
  });
  const graphsPending = !!run && (workflow.isPending || graphQs.pending);
  // Only when EVERY candidate has settled: an early pick could be replaced by a better fit a moment later.
  const choice = React.useMemo(
    () =>
      run && !graphQs.pending
        ? pickGraph(
            graphQs.graphs.map((g) => ({ versionId: g.version.id, version: g.version.version, stateKeys: g.states.map((s) => s.key), transitions: g.transitions.map((t) => ({ key: t.key, from: t.fromStateKey, to: t.toStateKey })) })),
            neededKeys(run.history, run.state),
          )
        : null,
    [run, graphQs.pending, graphQs.graphs],
  );
  const graph = choice?.kind === "ok" ? (graphQs.graphs.find((g) => g.version.id === choice.versionId) ?? null) : null;

  const overlay = React.useMemo(() => (run ? runOverlay(run.history, run.state, run.status) : undefined), [run]);
  const transitionNames = React.useMemo(() => Object.fromEntries((graph?.transitions ?? []).map((t) => [t.key, t.name])), [graph]);
  const timeline = React.useMemo(() => (run ? buildTimeline(run.history, { transitionNames, meUserId: me.userId }) : []), [run, transitionNames, me.userId]);
  const [cancelling, setCancelling] = React.useState(false);
  const [replay, setReplay] = React.useState<DryRunInitial | null>(null);

  const crumbs = [{ label: "Runs", href: `${base}/runs` }];
  if (!validId || (runQ.isError && asPlatformError(runQ.error)?.status === 404)) {
    return (
      <>
        <PageHeader crumbs={[...crumbs, { label: "Not found" }]} />
        <EmptyState className="py-24" icon={<PlayCircleIcon />} title="Run not found" description="It may not exist, or you can't see it." />
      </>
    );
  }
  if (runQ.isError) {
    return (
      <>
        <PageHeader crumbs={[...crumbs, { label: "Run" }]} />
        <ErrorState title="Couldn&apos;t load this run" description={describeError(runQ.error).title} onRetry={() => void runQ.refetch()} retrying={runQ.isRefetching} className="p-4" />
      </>
    );
  }
  if (!run) {
    return (
      <>
        <PageHeader crumbs={[...crumbs, { label: <Skeleton className="h-4 w-32" /> }]} />
        <div className="flex flex-1 gap-4 p-4">
          <Skeleton className="flex-1" />
          <Skeleton className="w-[400px]" />
        </div>
      </>
    );
  }

  const record = opsRecordUrl(wsId, run);
  const runInOps = opsRunUrl(wsId, run.id);
  const lineage = describeLineage(run.id, run.lineage);
  const canMonitor = can("monitor_runs");
  const startedBy = startedByLabel(run.startedBy, me.userId, run.startedBy ? members.get(run.startedBy) : null);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        crumbs={[
          ...crumbs,
          {
            label: (
              <span className="flex items-center gap-2">
                {run.workflowName} <span className="font-mono text-xs font-normal text-muted-foreground">#{run.runNo}</span>
              </span>
            ),
          },
        ]}
        // four buttons plus the crumbs and status need more room than the default tiers give
        actionsCollapseBelow={{ 2: 900, 3: 900 }}
        actionItems={[
          {
            id: "live-status",
            priority: 1,
            label: "Live status",
            content: (
              <span data-testid="live-status" data-status={live} className="mr-1 hidden text-xs text-muted-foreground sm:inline">
                {live === "live" ? "Live" : live === "connecting" ? "Connecting…" : "Reconnecting…"}
              </span>
            ),
          },
          ...(record
            ? [{
                id: "record",
                priority: 3 as const,
                label: "Open record in ops",
                icon: <ExternalLinkIcon />,
                onSelect: () => void window.open(record, "_blank", "noopener,noreferrer"),
                content: (
                  <Button size="sm" variant="ghost" asChild>
                    <a href={record} target="_blank" rel="noreferrer">
                      <ExternalLinkIcon />
                      Open record in ops
                    </a>
                  </Button>
                ),
              }]
            : []),
          ...(runInOps
            ? [{
                id: "run-in-ops",
                priority: 3 as const,
                label: "Open run in ops",
                onSelect: () => void window.open(runInOps, "_blank", "noopener,noreferrer"),
                content: (
                  <Button size="sm" variant="ghost" asChild>
                    <a href={runInOps} target="_blank" rel="noreferrer">
                      Open run in ops
                    </a>
                  </Button>
                ),
              }]
            : []),
          {
            id: "workflow",
            priority: 2,
            label: "Open workflow",
            onSelect: () => router.push(`${base}/workflows/${run.workflowId}`),
            content: (
              <Button size="sm" variant="ghost" asChild>
                <Link href={`${base}/workflows/${run.workflowId}`}>Open workflow</Link>
              </Button>
            ),
          },
          ...(canCancelRun(me, run)
            ? [{
                id: "cancel",
                priority: 1 as const,
                label: "Cancel run",
                content: (
                  <Button size="sm" variant="outline" className="text-destructive hover:text-destructive max-sm:pointer-coarse:min-w-11" onClick={() => setCancelling(true)}>
                    <XCircleIcon />
                    <span className="max-sm:sr-only">Cancel run</span>
                  </Button>
                ),
              }]
            : []),
        ]}
      >
        <RunStatusBadge status={run.status} className="ml-1" />
      </PageHeader>
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="relative min-h-[320px] min-w-0 flex-1 border-b lg:border-r lg:border-b-0" data-testid="run-canvas">
          {graph && choice?.kind === "ok" ? (
            <>
            <p data-testid="graph-caption" className="absolute top-2 left-3 z-10 rounded-sm bg-background/90 px-2 py-0.5 text-xs text-muted-foreground">{graphCaption(choice.version)}</p>
            <FlowCanvas
              states={graph.states}
              transitions={graph.transitions}
              emitters={graph.emitters}
              timers={graph.timers}
              statusColumn={null}
              readOnly
              runOverlay={overlay}
              selection={null}
              onSelect={none}
              onMoveState={noop}
              onConnect={none}
              onDelete={none}
            />
            </>
          ) : graphsPending ? (
            <Skeleton className="h-full w-full" />
          ) : choice?.kind === "ambiguous" ? (
            <p data-testid="graph-notice" className="p-6 text-sm text-muted-foreground">Several versions of this workflow fit this run and differ, and the run doesn&apos;t record which one it used, so no graph is drawn. The timeline shows what happened.</p>
          ) : (
            <p data-testid="graph-notice" className="p-6 text-sm text-muted-foreground">The graph this run went through isn&apos;t available (it may belong to a version that was removed, or you can&apos;t read it).</p>
          )}
        </div>
        <aside className="w-full shrink-0 overflow-y-auto bg-background lg:w-[420px]">
          <div className="border-b px-4 py-3">
            <p className="text-sm" data-testid="run-state">
              <span className="text-muted-foreground">{run.status === "running" ? "Currently in " : "Ended in "}</span>
              <span className="font-medium">{run.state?.name ?? "—"}</span>
            </p>
          </div>

          <Section title="Lineage">
            <KeyValue
              items={[
                { label: "Started by", value: startedBy },
                { label: "Origin", value: lineage.label },
                ...(lineage.parentRunId ? [{ label: "Parent run", value: <RunLink base={base} id={lineage.parentRunId} /> }] : []),
                ...(lineage.rootRunId ? [{ label: "Root run", value: <RunLink base={base} id={lineage.rootRunId} /> }] : []),
                { label: "Started", value: <RelTime iso={run.startedAt} /> },
                { label: "Updated", value: <RelTime iso={run.updatedAt} /> },
              ]}
            />
          </Section>

          <Section title={`Emitted (${run.events.length})`}>
            <EmittedList events={run.events} jobs={run.jobs} />
          </Section>

          <Section title={`Jobs (${run.jobs.length})`}>
            <JobsList jobs={run.jobs} runId={run.id} />
            {canMonitor && run.jobs.length > 0 && (
              <Link href={`${base}/events${ledgerSearch("jobs", { run: run.id })}`} className="text-xs text-primary hover:underline">
                Open in Events &amp; jobs
              </Link>
            )}
          </Section>

          <Section title="Timeline">
            <ol data-testid="run-timeline" className="relative space-y-3 border-l pl-4">
              {timeline.map((t) => (
                <TimelineItem
                  key={t.id}
                  entry={t}
                  who={t.actor === "You" || !t.actorId ? t.actor : (members.get(t.actorId) ?? t.actor)}
                  replay={t.kind === "transition" && t.transitionKey ? { hint: replayHint(t.id), start: () => setReplay({ runId: run.id, runLabel: `#${run.runNo} · ${run.state?.name ?? "no state"}`, key: t.transitionKey!, input: t.input, replayOf: t.id }) } : undefined}
                />
              ))}
            </ol>
          </Section>

          <Section title="Context">
            <Field label="Run context" htmlFor="run-context">
              <ReadOnlyJson id="run-context" value={run.context} rows={8} />
            </Field>
          </Section>
        </aside>
      </div>
      {replay && <DryRunPanel workflowId={run.workflowId} canDesign={can("design_workflows")} open initial={replay} onOpenChange={(o) => !o && setReplay(null)} />}
      <CancelDialog open={cancelling} onOpenChange={setCancelling} runId={run.id} />
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 border-b px-4 py-3">
      <h2 className={eyebrowClass}>{title}</h2>
      {children}
    </section>
  );
}

function RunLink({ base, id }: { base: string; id: string }) {
  return (
    <Link className="font-mono text-primary hover:underline" href={`${base}/runs/${id}`}>
      {id.slice(0, 8)}
    </Link>
  );
}

const STEP_TONE: Record<string, string> = {
  passed: "text-success-foreground",
  failed: "text-destructive",
  warned: "text-warning-foreground",
  skipped: "text-muted-foreground",
  queued: "text-sky-700 dark:text-sky-400",
};

function TimelineItem({ entry: e, who, replay }: { entry: TimelineEntry; who: string; replay?: { hint: string | null; start: () => void } }) {
  const [open, setOpen] = React.useState(false);
  return (
    <li data-testid="timeline-entry" data-kind={e.kind} className="text-sm">
      <span className="absolute -left-1.5 mt-1.5 size-3 rounded-full border-2 border-background bg-primary" />
      <p>
        <span className="font-medium">{e.title}</span> {e.movement && <span className="text-muted-foreground">{e.movement}</span>}
      </p>
      <p className="text-xs text-muted-foreground">
        {who} · <RelTime iso={e.createdAt} />
        {e.note && ` · ${e.note}`}
      </p>
      {e.steps.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="steps-summary">
          Pipeline: {(["passed", "failed", "warned", "skipped", "queued"] as const).filter((k) => e.summary[k] > 0).map((k) => `${e.summary[k]} ${k}`).join(" · ")}
        </p>
      )}
      {e.steps.length > 0 && (
        <ul className="mt-1 space-y-0.5 rounded-md border bg-muted/30 px-2 py-1.5 text-xs" aria-label={`Pipeline steps of ${e.title}`}>
          {e.steps.map((s, i) => (
            <li key={i} data-testid="timeline-step" data-stage={s.stage} data-status={s.status} className="flex flex-wrap gap-x-2">
              <span className="w-24 shrink-0 font-medium">{STAGE_LABEL[s.stage] ?? s.stage}</span>
              <span className={STEP_TONE[s.status]}>{s.status}</span>
              {s.key && <code className="text-muted-foreground">{s.key}</code>}
              <span className="text-muted-foreground tabular-nums">{s.durationMs} ms</span>
              {s.message && <span className="basis-full pl-24 text-muted-foreground">{s.message}</span>}
            </li>
          ))}
        </ul>
      )}
      {replay && (
        <div className="mt-1">
          <Button size="sm" variant="outline" className="h-7 text-xs" disabled={replay.hint !== null} onClick={replay.start} data-testid="replay-dry-run" aria-describedby={replay.hint ? `replay-hint-${e.id}` : undefined}>
            <FlaskConicalIcon />
            Replay as dry run
          </Button>
          {replay.hint && (
            <p id={`replay-hint-${e.id}`} className="mt-1 text-xs text-muted-foreground">
              {replay.hint}
            </p>
          )}
        </div>
      )}
      {(e.hasInput || e.hasChanges) && (
        <div className="mt-1">
          <button type="button" className="text-xs text-primary hover:underline" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? "Hide details" : "Show details"}
          </button>
          {open && (
            <div className="mt-1 space-y-2">
              {e.hasInput && (
                <Field label="Input" htmlFor={`in-${e.id}`}>
                  <ReadOnlyJson id={`in-${e.id}`} value={e.input} rows={4} />
                </Field>
              )}
              {e.hasChanges && (
                <Field label="Changes" htmlFor={`ch-${e.id}`}>
                  <ReadOnlyJson id={`ch-${e.id}`} value={e.changes} rows={4} />
                </Field>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function EmittedList({ events, jobs }: { events: EventDTO[]; jobs: JobDTO[] }) {
  if (events.length === 0) return <p className="text-sm text-muted-foreground">No emitters fired yet.</p>;
  return (
    <ul className="space-y-1.5">
      {events.map((e) => (
        <li key={e.id} className="rounded-md border p-2 text-xs">
          <div className="flex items-center gap-1.5">
            <ZapIcon className="size-3 text-violet-500" />
            <span className="font-medium">{e.type}</span>
            <span className="text-muted-foreground">{e.source}</span>
          </div>
          {jobs
            .filter((j) => j.eventId === e.id)
            .map((j) => (
              <div key={j.id} className="mt-1 flex items-center gap-2 pl-4">
                <JobStatusBadge job={j} />
                <span className="text-muted-foreground">{j.kind}</span>
              </div>
            ))}
        </li>
      ))}
    </ul>
  );
}

function JobsList({ jobs, runId }: { jobs: RunJobDTO[]; runId: string }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { me } = useWorkspace();
  const [refusal, setRefusal] = React.useState<{ job: string; title: string } | null>(null);
  // The same job is queued again, so it keeps its idempotency key: a connector call is not sent twice.
  const retry = useMutation({
    mutationFn: (id: string) => platform.post<JobDTO>(`/v1/jobs/${id}/retry`),
    onSuccess: () => {
      setRefusal(null);
      toast.success("Step queued again");
    },
    onError: (e, id) => setRefusal({ job: id, title: describeError(e).title }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.run(runId) }),
  });
  if (jobs.length === 0) return <p className="text-sm text-muted-foreground">No jobs.</p>;
  return (
    <ul className="space-y-1.5">
      {jobs.map((j) => {
        const origin = jobOrigin(j);
        return (
          <li key={j.id} data-testid="run-job" className="rounded-md border p-2 text-xs">
            <div className="flex items-center gap-2">
              <JobStatusBadge job={j} />
              <span className="font-medium">{j.kind}</span>
              <span className="ml-auto text-muted-foreground tabular-nums">
                {j.attempts}/{j.maxAttempts}
              </span>
            </div>
            {origin && <p className="mt-1 text-muted-foreground">{origin}</p>}
            {j.connectorCall && (
              <p className="mt-1 text-muted-foreground" data-testid="job-connector" data-outcome={j.connectorCall.outcome}>
                {connectorLine(j.connectorCall)}
              </p>
            )}
            {j.lastError && <p className="mt-1 break-words text-destructive">{j.lastError}</p>}
            {j.status === "dead" && (
              <div className="mt-1.5">
                <Button size="sm" variant="outline" className="h-7 text-xs" disabled={!canRetryJob(me, j) || retry.isPending} aria-describedby={canRetryJob(me, j) ? undefined : `retry-hint-${j.id}`} onClick={() => retry.mutate(j.id)} data-testid="job-retry">
                  {retry.isPending && retry.variables === j.id ? <Loader2Icon className="animate-spin" /> : <RotateCcwIcon />}
                  Retry failed step
                </Button>
                {!canRetryJob(me, j) && (
                  <p id={`retry-hint-${j.id}`} className="mt-1 text-muted-foreground">
                    {retryHint(me, j)}
                  </p>
                )}
                {refusal?.job === j.id && (
                  <p role="alert" className="mt-1 text-destructive">
                    {refusal.title}
                  </p>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function CancelDialog({ open, onOpenChange, runId }: { open: boolean; onOpenChange: (o: boolean) => void; runId: string }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const [reason, setReason] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const cancel = useMutation({
    mutationFn: (body: CancelRunRequest) => platform.post<RunDTO>(`/v1/runs/${runId}/cancel`, body),
    onSuccess: () => {
      toast.success("Run cancelled");
      onOpenChange(false);
      setReason("");
    },
    // A refusal is shown with its reason and the screen goes back to what the server says (the run may have ended).
    onError: (e) => setError(describeError(e).title),
    onSettled: async () => {
      await Promise.all([queryClient.invalidateQueries({ queryKey: qk.run(runId) }), queryClient.invalidateQueries({ queryKey: qk.runsAll(wsId) })]);
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setError(null);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Cancel this run?</DialogTitle>
          <DialogDescription>It stops where it is. Jobs already queued still run.</DialogDescription>
        </DialogHeader>
        <Field label="Reason (optional)" htmlFor="cancel-reason" error={error}>
          <Textarea id="cancel-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="ghost" onClick={() => { setError(null); onOpenChange(false); }}>
            Keep running
          </Button>
          <Button variant="destructive" disabled={cancel.isPending} onClick={() => { setError(null); cancel.mutate(cancelBody(reason)); }}>
            {cancel.isPending && <Loader2Icon className="animate-spin" />}
            Cancel this run
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
