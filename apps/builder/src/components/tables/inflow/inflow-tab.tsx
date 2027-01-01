"use client";

import * as React from "react";
import Link from "next/link";
import { PlayIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import type { InflowSync, TableDTO } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import { isActiveRun, runnable } from "@/components/inflow/run-view";
import { inflowRunBadge, scheduleText, triggerLabel, type Tone } from "@/components/inflow/sync-list";
import { describeError } from "@/lib/errors";
import { useInflowRealtime } from "@/lib/use-inflow-realtime";
import { useWorkspace } from "@/lib/workspace";
import { dropHeld, heldKey, heldOf, useHeldVersion } from "./held";
import { inflowTabMode } from "./inflow-access";
import { SyncEditor } from "./sync-editor";
import { SyncOps } from "./sync-ops";
import { useRunNow } from "./sync-runs";
import { useConnections, useLastRun, useSyncs } from "./use-inflow-data";

const TONE: Record<Tone, string> = {
  info: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  success: "bg-success-subtle text-success-foreground",
  danger: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  warning: "bg-warning-subtle text-warning-foreground",
  muted: "bg-muted text-muted-foreground",
};

type Open = { uid: number; syncId: string | null };
let nextUid = 1;

/**
 * The table's Inflow tab: its syncs (trigger, schedule, last run) and the editor for one. Seeing it needs
 * `view_inflow_runs` (or `manage_inflow`, which the server also lets read); creating, editing and deleting need
 * `manage_inflow` (02 §3). Run now sits on each row; the editor of a saved sync also shows its run history, dry-run preview, webhook and CSV import
 * (`SyncOps`). One realtime channel (`ws:<id>:inflow`) serves the whole tab.
 */
export function InflowTab({ table }: { table: TableDTO }) {
  const { wsId, base, can, me } = useWorkspace();
  const mode = inflowTabMode(me);
  const canManage = mode === "manage" && !table.archivedAt;
  const canView = mode !== null;
  // `run_inflow_import` alone: the server lists the CSV syncs only, and the tab offers no editor, just the import and the history.
  const importOnly = mode === "import";
  const canImport = mode === "import" || mode === "view_import";
  const syncs = useSyncs(table.id, canView);
  const connections = useConnections(wsId, canView);
  const live = useInflowRealtime(canView);
  const heldVersion = useHeldVersion();
  void heldVersion;
  const allHeld = heldOf(table.id);
  // Come back to a draft that was left unsaved (another tab, another page).
  const [open, setOpen] = React.useState<Open | null>(() => {
    const first = heldOf(table.id)[0];
    return first ? { uid: nextUid++, syncId: first.syncId } : null;
  });

  // The "leaving the page" warning is registered by held.ts for as long as any draft is held.
  // A settled list without a held sync means it is gone: release its draft (unless it is the one open, which offers Discard).
  const settled = syncs.isSuccess && !syncs.isFetching;
  const listed = syncs.data;
  const openId = open?.syncId ?? null;
  React.useEffect(() => {
    if (!settled || !listed) return;
    for (const h of heldOf(table.id)) if (h.syncId !== null && h.syncId !== openId && !listed.some((s) => s.id === h.syncId)) dropHeld(h.key);
  }, [settled, listed, openId, table.id]);

  if (!canView) {
    return (
      <div className="rounded-lg border bg-background">
        <EmptyState title="Inflow is not available to you" description="Seeing a table's syncs needs the view_inflow_runs or run_inflow_import permission." />
      </div>
    );
  }
  const list = syncs.data ?? [];
  // A held draft of a sync that is gone (deleted elsewhere) is not listed as unsaved work; opening it offers Discard.
  const held = allHeld.filter((h) => h.syncId === null || !syncs.isSuccess || list.some((s) => s.id === h.syncId));
  const connectionName = (id: string | null) => connections.data?.find((c) => c.id === id)?.name ?? (id ? "Unknown connection" : "None");
  const current = open?.syncId ? (list.find((s) => s.id === open.syncId) ?? null) : null;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{syncs.isSuccess ? (list.length === 1 ? "1 sync" : `${list.length} syncs`) : "Syncs"}</p>
        {canManage && (
          <Button size="sm" disabled={open !== null && open.syncId === null} onClick={() => setOpen({ uid: nextUid++, syncId: null })}>
            <PlusIcon /> Add sync
          </Button>
        )}
      </div>
      {!canManage && (
        <p className="text-xs text-muted-foreground">
          {table.archivedAt
            ? "This table is archived."
            : importOnly
              ? "You can import files into the CSV syncs of this table and see their history: the run_inflow_import permission. Changing a sync needs manage_inflow."
              : "You can see syncs but not change them: that needs the manage_inflow permission."}
        </p>
      )}
      {can("manage_roles") && (
        // Inflow access is two permissions on roles (spec 5.6), not a table grant: link to the roles filtered to them.
        <p className="text-xs text-muted-foreground">
          Who can manage, see or import into syncs is set on roles:{" "}
          <Link data-testid="inflow-access-link" className="underline" href={`${base}/settings/roles?permission=manage_inflow&permission=view_inflow_runs&permission=run_inflow_import`}>
            Settings → Roles (manage_inflow, view_inflow_runs, run_inflow_import)
          </Link>
        </p>
      )}
      {held.length > 0 && (
        <p role="status" data-testid="inflow-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground">
          Not saved: {held.map((h) => h.draft.name.trim() || "New sync").join(", ")}. Unsaved sync changes are kept while you stay in the builder, but reloading or closing the page loses them.
        </p>
      )}
      {connections.isError && (
        <p role="alert" data-testid="inflow-connections-error" className="text-xs text-destructive">
          Could not load the connections, so connection names, Run now, preview and import may be missing. Reload to try again.
        </p>
      )}
      {syncs.isPending ? (
        <p className="text-sm text-muted-foreground">Loading syncs…</p>
      ) : syncs.isError ? (
        <div className="flex items-center gap-2 text-sm text-destructive">
          {describeError(syncs.error).title}
          <Button size="sm" variant="outline" onClick={() => void syncs.refetch()}>
            <RefreshCwIcon /> Retry
          </Button>
        </div>
      ) : list.length === 0 ? (
        !open && (
          <div className="rounded-lg border bg-background">
            <EmptyState title="No syncs yet" description="A sync pulls records from a connection into this table on a schedule, on a webhook, or when someone starts it." />
          </div>
        )
      ) : (
        <ul className="divide-y rounded-lg border bg-background" aria-label="Syncs">
          {list.map((s) => (
            <SyncRow key={s.id} sync={s} connection={connectionName(s.connectionId)} connectorKey={connections.data?.find((c) => c.id === s.connectionId)?.connectorKey} canRun={can("manage_inflow")} archived={!!table.archivedAt} selected={open?.syncId === s.id} onOpen={() => setOpen({ uid: nextUid++, syncId: s.id })} />
          ))}
        </ul>
      )}
      {open && current && importOnly && (
        <SyncOps key={current.id} table={table} sync={current} canManage={false} canImport overrides={{}} overridesState="saved" live={live} />
      )}
      {open && !importOnly && (open.syncId === null || current) && (
        <SyncEditor
          key={open.uid}
          table={table}
          sync={current}
          canEdit={canManage}
          canImport={canImport}
          live={live}
          onCreated={(created) => setOpen((o) => (o ? { ...o, syncId: created.id } : o))}
          onClose={() => setOpen(null)}
          onDeleted={() => setOpen(null)}
        />
      )}
      {open && open.syncId !== null && !current && syncs.isSuccess && (
        <p className="text-sm text-muted-foreground">
          This sync no longer exists.{" "}
          <Button
            size="sm"
            variant="link"
            className="h-auto p-0"
            onClick={() => {
              dropHeld(heldKey(table.id, open.syncId));
              setOpen(null);
            }}
          >
            Discard its unsaved changes and close
          </Button>
        </p>
      )}
    </div>
  );
}

function SyncRow({ sync, connection, connectorKey, canRun, archived, selected, onOpen }: { sync: InflowSync; connection: string; connectorKey: string | undefined; canRun: boolean; archived: boolean; selected: boolean; onOpen: () => void }) {
  const run = useLastRun(sync.id, true);
  const now = useRunNow(sync);
  // A CSV sync runs by importing a file, and a webhook sync when its source posts: Run now applies to the others.
  const runnableNow = canRun && runnable(sync, connectorKey, archived);
  const active = run.data ? isActiveRun(run.data.status) : false;
  const badge = run.data ? inflowRunBadge(run.data.status) : null;
  return (
    <li data-testid="sync-row" data-sync-id={sync.id} className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-sm", selected && "bg-muted/50")}>
      <div className="min-w-40 flex-1">
        <p className="font-medium">
          {sync.name}
          {!sync.enabled && <span className="ml-2 text-xs font-normal text-muted-foreground">Disabled</span>}
        </p>
        <p className="text-xs text-muted-foreground">
          {connection} · {sync.stream}
        </p>
      </div>
      <span className="w-24 text-xs" data-testid="sync-trigger">
        {triggerLabel(sync.trigger)}
      </span>
      <span className="w-40 text-xs" data-testid="sync-schedule">
        {scheduleText(sync)}
      </span>
      <span className="w-28 text-xs" data-testid="sync-last-run">
        {run.isPending ? (
          "…"
        ) : badge && run.data ? (
          <span data-status={run.data.status} className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap", TONE[badge.tone])}>
            {badge.label}
          </span>
        ) : (
          <span className="text-muted-foreground">{run.isError ? "Unknown" : "Never run"}</span>
        )}
      </span>
      {runnableNow && (
        <Button size="sm" variant="outline" aria-label={`Run ${sync.name} now`} disabled={now.busy || active} title={active ? "A run of this sync is already in progress" : undefined} onClick={() => void now.run()}>
          <PlayIcon /> Run now
        </Button>
      )}
      <Button size="sm" variant="outline" aria-label={`Open sync ${sync.name}`} onClick={onOpen}>
        Open
      </Button>
      {now.error && (
        <p role="alert" className="basis-full text-xs text-destructive">
          {now.error}{" "}
          <Button size="xs" variant="ghost" onClick={now.clearError}>
            Dismiss
          </Button>
        </p>
      )}
    </li>
  );
}
