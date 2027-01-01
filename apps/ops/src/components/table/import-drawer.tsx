"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { InflowRun, InflowSync } from "@wb/types";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@wb/ui/components/sheet";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { eyebrowClass } from "@wb/ui/lib/typography";
import { CsvImportPanel } from "@wb/core/inflow-import";
import { formatDateTime } from "@wb/core/format";
import { tk, useTableMeta } from "@wb/core/table-grid";
import { recentImports } from "./recent-imports";
import { useSyncRuns } from "./use-csv-syncs";

/**
 * "Import" in a drawer: pick one of the table's CSV syncs (the only choice is shown as is), then the shared import panel (upload,
 * preview, check, import). A finished import refreshes the table's rows. The server checks the caller's own table rights when the file
 * is uploaded, and says what is missing in its refusal.
 */
export function ImportDrawer({ tableId, syncs, open, onOpenChange }: { tableId: string; syncs: InflowSync[]; open: boolean; onOpenChange(open: boolean): void }) {
  const meta = useTableMeta(tableId);
  const queryClient = useQueryClient();
  const [chosen, setChosen] = React.useState<string | null>(null);
  const sync = syncs.find((s) => s.id === chosen) ?? syncs[0] ?? null;
  const runs = useSyncRuns(sync?.id ?? null, open);
  const recent = recentImports(runs.data?.items ?? []);
  // the rows change when an import finishes: refresh when a finished import id appears that was not there on the first answer
  const known = React.useRef<{ syncId: string | null; ids: Set<string> | null }>({ syncId: null, ids: null });
  const items = runs.data?.items;
  React.useEffect(() => {
    if (!items || !sync) return;
    const finished = items.filter((r) => r.trigger === "csv" && r.dryRun !== true && !["queued", "running", "paused"].includes(r.status)).map((r) => r.id);
    if (known.current.syncId !== sync.id || known.current.ids === null) {
      known.current = { syncId: sync.id, ids: new Set(finished) };
      return;
    }
    if (finished.some((id) => !known.current.ids!.has(id))) void queryClient.invalidateQueries({ queryKey: tk.rows(tableId) });
    known.current.ids = new Set(finished);
  }, [items, sync, queryClient, tableId]);

  const onRun = React.useCallback(
    (_run: InflowRun, kind: "check" | "import") => {
      void queryClient.invalidateQueries({ queryKey: ["ops-import-runs", sync?.id] });
      if (kind === "import") void queryClient.invalidateQueries({ queryKey: tk.rows(tableId) });
    },
    [queryClient, sync?.id, tableId],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-xl" data-testid="import-drawer">
        <SheetHeader>
          <SheetTitle>Import</SheetTitle>
          <SheetDescription>{meta.data ? `Import a CSV file into ${meta.data.name}.` : "Import a CSV file."}</SheetDescription>
        </SheetHeader>
        {sync && meta.data ? (
          <div className="space-y-4 p-4">
            {syncs.length > 1 && (
              <label className="flex items-center gap-2 text-sm">
                Import with
                <select aria-label="Import with" className={nativeSelectClass} value={sync.id} onChange={(e) => setChosen(e.target.value)}>
                  {syncs.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <CsvImportPanel key={sync.id} sync={sync} columns={meta.data.columns} onRun={onRun} surface="ops" />
            <div className="space-y-1">
              <h4 className={eyebrowClass}>Recent imports</h4>
              {recent.length === 0 ? (
                <p className="text-xs text-muted-foreground">No imports yet.</p>
              ) : (
                <ul data-testid="recent-imports" className="space-y-1 text-xs">
                  {recent.map((r) => (
                    <li key={r.id} className="flex flex-wrap gap-x-2">
                      <span className="font-medium">{r.outcome}</span>
                      <span className="text-muted-foreground">{r.counts}</span>
                      {r.startedAt && <time dateTime={r.startedAt} className="text-muted-foreground">{formatDateTime(r.startedAt)}</time>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">Loading…</p>
        )}
      </SheetContent>
    </Sheet>
  );
}
