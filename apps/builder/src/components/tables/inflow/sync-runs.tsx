"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { PlayIcon, RefreshCwIcon } from "lucide-react";
import type { InflowRun, InflowSync } from "@wb/types";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import { RelTime } from "@/components/runs/rel-time";
import { canCancelRun, cursorText, historyLimit, isActiveRun, newlyFinished, refusalText, runCountsText, runDuration, runOutcome, runTriggerLabel } from "@/components/inflow/run-view";
import { inflowRunBadge, type Tone } from "@/components/inflow/sync-list";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { RunErrors } from "./run-errors";
import { useSyncRuns } from "./use-inflow-data";
import { eyebrowClass } from "@wb/ui/lib/typography";

const TONE: Record<Tone, string> = {
  info: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  success: "bg-success-subtle text-success-foreground",
  danger: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  warning: "bg-warning-subtle text-warning-foreground",
  muted: "bg-muted text-muted-foreground",
};

function InflowRunBadge({ status }: { status: InflowRun["status"] }) {
  const b = inflowRunBadge(status);
  return (
    <span data-testid="run-status" data-status={status} className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap", TONE[b.tone])}>
      {b.label}
    </span>
  );
}

/**
 * Starts a run of the sync (`POST /v1/inflow/syncs/:id/run`, manage_inflow). A refusal is shown by its title
 * (`sync_running`: "A sync is already running", `quota_exceeded`: "The workspace quota is used up", `upsert_key_not_ready`, ...).
 * One click sends one request: the button is busy until the answer is in and the history has been asked again.
 */
export function useRunNow(sync: Pick<InflowSync, "id">) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const busyRef = React.useRef(false);
  const run = React.useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await platform.post<InflowRun>(`/v1/inflow/syncs/${sync.id}/run`);
      setError(null);
      await Promise.all([queryClient.invalidateQueries({ queryKey: qk.syncRunsAll() }), queryClient.invalidateQueries({ queryKey: qk.syncLastRun(sync.id) })]);
    } catch (e) {
      setError(refusalText(e));
      // A refusal may mean a run is already going (sync_running): show it.
      void queryClient.invalidateQueries({ queryKey: qk.syncRunsAll() });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [platform, queryClient, sync.id]);
  return { run, busy, error, clearError: () => setError(null) };
}

/** The run history of one sync: newest first, live (realtime + refetch), with the row counts, cursor, error, and the row errors on demand. */
export function SyncRuns({ sync, canManage, showRunNow, live }: { sync: InflowSync; canManage: boolean; showRunNow: boolean; live: "connecting" | "live" | "offline" }) {
  const [pages, setPages] = React.useState(0);
  const limit = historyLimit(pages);
  const runs = useSyncRuns(sync.id, limit, true);
  const now = useRunNow(sync);
  const items = React.useMemo(() => runs.data?.items ?? [], [runs.data]);
  const anyActive = items.some((r) => isActiveRun(r.status));
  // Realtime may be down and only the polled history noticed: when a run turns terminal, refresh its detail (errors) and the
  // sync's last-run badge once more, so nothing stays stale.
  const queryClient = useQueryClient();
  const wasActive = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    for (const id of newlyFinished(wasActive.current, items)) {
      void queryClient.invalidateQueries({ queryKey: qk.inflowRun(id) });
      void queryClient.invalidateQueries({ queryKey: qk.syncLastRun(sync.id) });
    }
    wasActive.current = new Set(items.filter((r) => isActiveRun(r.status)).map((r) => r.id));
  }, [items, queryClient, sync.id]);

  return (
    <div className="space-y-2" data-testid="sync-runs">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className={eyebrowClass}>Runs</h4>
        <span data-testid="runs-live" className="text-xs text-muted-foreground">
          {live === "live" ? "Live" : live === "connecting" ? "Connecting…" : "Not live: refreshing while a run is active"}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button type="button" size="xs" variant="ghost" aria-label="Refresh runs" onClick={() => void runs.refetch()}>
            <RefreshCwIcon />
          </Button>
          {canManage && showRunNow && (
            <Button type="button" size="sm" disabled={now.busy || anyActive} title={anyActive ? "A run of this sync is already in progress" : undefined} onClick={() => void now.run()}>
              <PlayIcon /> Run now
            </Button>
          )}
        </div>
      </div>
      {now.error && (
        <p role="alert" data-testid="run-now-error" className="text-xs text-destructive">
          {now.error}
        </p>
      )}
      {runs.isError && runs.data && (
        <p role="alert" data-testid="runs-refresh-error" className="text-xs text-destructive">
          Could not refresh the history ({refusalText(runs.error)}). Showing the last answer.
        </p>
      )}
      {runs.isPending ? (
        <p className="text-xs text-muted-foreground">Loading runs…</p>
      ) : runs.isError && !runs.data ? (
        <div className="flex items-center gap-2 text-xs text-destructive">
          <span role="alert">{refusalText(runs.error)}</span>
          <Button size="xs" variant="outline" onClick={() => void runs.refetch()}>
            <RefreshCwIcon /> Retry
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">No runs yet</p>
      ) : (
        <ul aria-label="Run history" className="divide-y rounded-md border">
          {items.map((r) => (
            <RunItem key={r.id} run={r} canManage={canManage} />
          ))}
        </ul>
      )}
      {runs.data?.nextCursor && (
        <Button type="button" size="xs" variant="outline" disabled={runs.isFetching || limit >= historyLimit(Number.MAX_SAFE_INTEGER)} onClick={() => setPages((p) => p + 1)}>
          Show older runs
        </Button>
      )}
    </div>
  );
}

function RunItem({ run, canManage }: { run: InflowRun; canManage: boolean }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [showErrors, setShowErrors] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const active = isActiveRun(run.status);
  const duration = runDuration(run);

  async function cancel() {
    if (!(await confirm({ title: "Cancel this run?", description: "Pages already imported stay in the table.", confirmLabel: "Cancel run", cancelLabel: "Keep running", destructive: true }))) return;
    setCancelling(true);
    setError(null);
    try {
      await platform.post<InflowRun>(`/v1/inflow/runs/${run.id}/cancel`);
    } catch (e) {
      // run_not_running: it finished meanwhile; the refetch below shows how.
      setError(refusalText(e));
    } finally {
      setCancelling(false);
      void queryClient.invalidateQueries({ queryKey: qk.syncRunsAll() });
      void queryClient.invalidateQueries({ queryKey: qk.syncLastRunAll() });
      void queryClient.invalidateQueries({ queryKey: qk.inflowRun(run.id) });
    }
  }

  return (
    <li data-testid="run-item" data-run-id={run.id} data-status={run.status} data-dry-run={run.dryRun === true ? "true" : undefined} className="space-y-1.5 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <InflowRunBadge status={run.status} />
        <span data-testid="run-trigger" className="text-muted-foreground">
          {runTriggerLabel(run.trigger, run.dryRun === true)}
        </span>
        {run.startedAt && (
          <span className="text-muted-foreground">
            started <RelTime iso={run.startedAt} />
          </span>
        )}
        {duration && <span className="text-muted-foreground">took {duration}</span>}
        <span data-testid="run-pages" className="text-muted-foreground">
          {run.pages === 1 ? "1 page" : `${run.pages} pages`}
        </span>
        <div className="ml-auto flex gap-1.5">
          {run.rowsFailed > 0 && (
            <Button type="button" size="xs" variant="outline" aria-expanded={showErrors} onClick={() => setShowErrors((v) => !v)}>
              {showErrors ? "Hide errors" : "Show errors"}
            </Button>
          )}
          {canCancelRun(run, canManage) && (
            <Button type="button" size="xs" variant="outline" disabled={cancelling} onClick={() => void cancel()}>
              Cancel run
            </Button>
          )}
        </div>
      </div>
      <p data-testid="run-counts" className="font-mono">
        {runCountsText(run)}
      </p>
      <p data-testid="run-cursor" className="text-muted-foreground">
        cursor {cursorText(run)}
      </p>
      {(run.status === "failed" || run.status === "paused" || run.status === "partial" || run.status === "cancelled") && (
        <p data-testid="run-outcome" className={cn(run.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
          {runOutcome(run)}
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {showErrors && <RunErrors runId={run.id} active={active} />}
    </li>
  );
}
