"use client";

import { useQueryClient } from "@tanstack/react-query";
import type { ColumnDTO, InflowSync } from "@wb/types";
import { CsvImportPanel } from "@wb/core/inflow-import";
import { qk } from "@/lib/query-keys";

/** The CSV import of a sync (`@wb/core/inflow-import`); a started or checked run shows in the history above. */
export function CsvImport({ sync, columns }: { sync: Pick<InflowSync, "id" | "name" | "requireApproval">; columns: ColumnDTO[] }) {
  const queryClient = useQueryClient();
  return (
    <CsvImportPanel
      sync={sync}
      columns={columns}
      onRun={() => void Promise.all([queryClient.invalidateQueries({ queryKey: qk.syncRunsAll() }), queryClient.invalidateQueries({ queryKey: qk.syncLastRun(sync.id) })])}
    />
  );
}
