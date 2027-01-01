"use client";

// Start a comparison: a table and a calculated column. The server recomputes the column with the version of its rule in
// force and reports every row whose stored value differs. Needs `publish_rules`; opens the report on success.
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2Icon } from "lucide-react";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { asPlatformError, describeError } from "@/lib/errors";
import { useCompare, useCompareList } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { calcPickerMode, statusLabel } from "./compare-model";
import { CalcColumnPicker, isCalcColumn, useTableColumns, useWorkspaceTables } from "./table-pick";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

function compareStartErrorText(e: unknown): string {
  const code = asPlatformError(e)?.code;
  if (code === "conflict") return "A comparison of this column is already being built.";
  if (code === "hidden_column") return "This column is hidden from you.";
  return describeError(e).title;
}

export function CompareStartDialog({ open, onOpenChange, tableId: initialTable = "" }: { open: boolean; onOpenChange: (o: boolean) => void; tableId?: string }) {
  const { base, can } = useWorkspace();
  const router = useRouter();
  const start = useCompare();
  const { tables, query: modules } = useWorkspaceTables(open);
  const [picked, setPicked] = React.useState(initialTable);
  const [columnKey, setColumnKey] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const { columns, loaded } = useTableColumns(picked);
  const calc = columns.filter(isCalcColumn);
  const mode = calcPickerMode(picked, loaded, calc.length);
  const col = mode === "manual" ? columnKey.trim() : calc.some((c) => c.key === columnKey) ? columnKey : "";
  const recent = useCompareList(open && can("publish_rules") ? picked : undefined);
  const reports = Array.isArray(recent.data) ? recent.data.filter((r) => r && typeof r.id === "string").slice(0, 5) : [];

  const changeOpen = (o: boolean) => {
    if (!o) {
      setError(null);
      setColumnKey("");
    }
    onOpenChange(o);
  };
  if (!can("publish_rules")) return null;

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-md" data-testid="compare-start-dialog">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!picked || !col) return;
            setError(null);
            start.mutate(
              { tableId: picked, columnKey: col },
              {
                onSuccess: (r) => {
                  changeOpen(false);
                  router.push(`${base}/rules/compare/${r.id}`);
                },
                onError: (err) => setError(compareStartErrorText(err)),
              },
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>Compare a calculated column</DialogTitle>
            <DialogDescription>Recompute the column with its rule and list every row whose stored value differs.</DialogDescription>
          </DialogHeader>
          <Field label="Table" htmlFor="compare-table" error={modules.isError ? "Tables could not be loaded." : undefined}>
            <select id="compare-table" aria-invalid={modules.isError ? true : undefined} aria-describedby={modules.isError ? "compare-table-error" : undefined} data-testid="compare-table" className={`${nativeSelectClass} w-full`} value={picked} onChange={(e) => { setPicked(e.target.value); setColumnKey(""); }}>
              <option value="">Choose...</option>
              {tables.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Calculated column" htmlFor="compare-column" error={error}>
            <CalcColumnPicker id="compare-column" testId="compare-column" mode={mode} calc={calc} value={mode === "manual" ? columnKey : col} disabled={!picked} onChange={setColumnKey} className={`${nativeSelectClass} w-full`} />
          </Field>
          {reports.length > 0 ? (
            <div data-testid="compare-recent" className="space-y-1 text-xs">
              <p className="text-muted-foreground">Recent reports for this table</p>
              <ul className="space-y-0.5">
                {reports.map((r) => (
                  <li key={r.id}>
                    <Link className="underline" href={`${base}/rules/compare/${r.id}`}>{String(r.columnKey)} v{String(r.versionNo)}</Link> <span className="text-muted-foreground">{statusLabel(r.status)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={start.isPending || !picked || !col} data-testid="compare-start-submit">
              {start.isPending && <Loader2Icon className="animate-spin" />}
              Start comparison
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
