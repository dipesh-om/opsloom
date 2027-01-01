"use client";

// Table and column pickers shared by the explain form and the compare dialog. Reads the workspace's modules and one table.
import { useQuery } from "@tanstack/react-query";
import type { ColumnDTO, ModuleDTO, TableDTO } from "@wb/types";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { MANUAL_COLUMN_HINT, type PickerMode } from "./compare-model.ts";

export function useWorkspaceTables(enabled = true) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`), enabled, retry: false });
  const tables = (Array.isArray(modules.data) ? modules.data : []).flatMap((m) => (Array.isArray(m?.tables) ? m.tables : [])).filter((t) => t && typeof t.id === "string");
  return { tables, query: modules };
}

export function useTableColumns(tableId: string) {
  const platform = usePlatform();
  const query = useQuery({ queryKey: qk.table(tableId), queryFn: () => platform.get<TableDTO>(`/v1/tables/${tableId}`), enabled: !!tableId, retry: false });
  const loaded = query.isSuccess;
  const columns: ColumnDTO[] = Array.isArray(query.data?.columns) ? query.data.columns.filter((c) => c && typeof c.key === "string") : [];
  return { columns, query, loaded };
}

/** Calculated columns: those with a `calc` that names a rule. */
export const isCalcColumn = (c: ColumnDTO): boolean => {
  const calc = (c as { calc?: { rule?: unknown } | null }).calc;
  return !!calc && typeof calc === "object" && typeof calc.rule === "string";
};

/** The calculated-column control: a list, or (when the table lists none) a text input for the key. Same test id either way. */
export function CalcColumnPicker({ id, testId, mode, calc, value, onChange, disabled, className }: { id: string; testId: string; mode: PickerMode; calc: ColumnDTO[]; value: string; onChange: (v: string) => void; disabled?: boolean; className?: string }) {
  if (mode === "manual") {
    return (
      <>
        <input id={id} data-testid={testId} className={className} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} autoComplete="off" aria-describedby={`${id}-hint`} />
        <p id={`${id}-hint`} data-testid={`${testId}-hint`} className="text-xs text-muted-foreground">{MANUAL_COLUMN_HINT}</p>
      </>
    );
  }
  return (
    <select id={id} data-testid={testId} className={className} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose...</option>
      {calc.map((c) => (
        <option key={c.id} value={c.key}>{c.label}</option>
      ))}
    </select>
  );
}
