"use client";

import type { InflowSync, InflowSyncInput, TableDTO } from "@wb/types";
import { useWorkspace } from "@/lib/workspace";
import type { LiveStatus } from "@/lib/runs-channel";
import { CsvImport } from "./csv-import";
import { SyncPreview } from "./sync-preview";
import { SyncRuns } from "./sync-runs";
import { runnable } from "@/components/inflow/run-view";
import { useConnections } from "./use-inflow-data";
import { WebhookPanel } from "./webhook-panel";

/**
 * What can be done with a saved sync besides editing it: run history (anyone who can see runs), and, with `manage_inflow` only,
 * Run now, the dry-run preview, the webhook URL and secret (webhook syncs); CSV import (syncs on a CSV connection) also with `run_inflow_import`. A holder of
 * `view_inflow_runs` alone sees the history and nothing else: none of the others is rendered, so none of their requests is made.
 */
export function SyncOps({
  table,
  sync,
  canManage,
  canImport = false,
  overrides,
  overridesState,
  live,
}: {
  table: TableDTO;
  sync: InflowSync;
  canManage: boolean;
  /** `run_inflow_import`: the CSV import panel and the history, nothing else. */
  canImport?: boolean;
  /** The editor's valid unsaved changes, to preview them before saving. */
  overrides: Partial<InflowSyncInput>;
  overridesState: "saved" | "unsaved" | "invalid";
  /** The tab's realtime connection (one channel per page, opened by the tab). */
  live: LiveStatus;
}) {
  const { wsId } = useWorkspace();
  const connections = useConnections(wsId, true);
  const connectorKey = connections.data?.find((c) => c.id === sync.connectionId)?.connectorKey;
  const isCsv = connectorKey === "csv";
  const canRun = canManage && !table.archivedAt;
  const canImportFile = (canManage || canImport) && !table.archivedAt;
  // Which panels apply depends on the connection's kind (a CSV sync is not run or previewed like the others): wait to know it.
  const kindKnown = connections.isSuccess;
  const canRunNow = kindKnown && runnable(sync, connectorKey, !!table.archivedAt);

  return (
    <section aria-label={`Runs and imports of ${sync.name}`} data-testid="sync-ops" className="space-y-4 border-t pt-4">
      {!canRun && !canImport && (
        <p className="text-xs text-muted-foreground">{table.archivedAt ? "This table is archived, so nothing can be started." : "Running a sync, previewing it and importing files need the manage_inflow permission."}</p>
      )}
      {connections.isError && (
        <p role="alert" data-testid="connections-error" className="text-xs text-destructive">
          Could not load this sync&apos;s connection, so Run now, preview and import are hidden. Reload to try again.
        </p>
      )}
      <SyncRuns sync={sync} canManage={canRun} showRunNow={canRunNow} live={live} />
      {canRun && kindKnown && !isCsv && <SyncPreview key={sync.id} sync={sync} columns={table.columns} overrides={overrides} overridesState={overridesState} />}
      {canRun && sync.trigger === "webhook" && <WebhookPanel key={sync.id} sync={sync} />}
      {canImportFile && kindKnown && isCsv && <CsvImport key={sync.id} sync={sync} columns={table.columns} />}
    </section>
  );
}
