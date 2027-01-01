"use client";

import * as React from "react";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import type { ColumnDTO, ConstraintChangeResult, RowDetailDTO, SetConstraintRequest, TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { canBeUnique } from "./column-settings";
import { constraintRefusal, constraintView, countLabel } from "./type-change";

type Kind = "required" | "unique";

/** Toggles required / unique on a column: turning one on previews the violating records first and applies only with none. */
export function ConstraintDialog({ table, column, open, onOpenChange }: { table: TableDTO; column: ColumnDTO; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <ConstraintForm table={table} column={column} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ConstraintForm({ table, column, onDone }: { table: TableDTO; column: ColumnDTO; onDone: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [pending, setPending] = React.useState<{ kind: Kind; value: boolean; result: ConstraintChangeResult | null } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // The latest click: a dry run answering an earlier click (Required, then Unique) must not set the state.
  const [target, setTarget] = React.useState<{ kind: Kind; value: boolean } | null>(null);
  const latest = React.useRef(0);
  const current: Record<Kind, boolean> = { required: column.required, unique: column.unique };

  const call = (kind: Kind, body: SetConstraintRequest) => platform.put<ConstraintChangeResult>(`/v1/columns/${column.id}/${kind}`, body);

  const preview = useMutation({
    mutationFn: ({ kind }: { kind: Kind; click: number }) => call(kind, { value: true, dryRun: true }),
    onSuccess: (result, { kind, click }) => {
      if (click === latest.current) setPending({ kind, value: true, result });
    },
    onError: (e, { click }) => {
      if (click === latest.current) setError(describeError(e).title);
    },
  });
  const apply = useMutation({
    mutationFn: () => call(pending!.kind, { value: pending!.value }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
      onDone();
    },
    onError: (e) => {
      const err = asPlatformError(e);
      // Rows changed since the preview: show the violators the server found now, Apply stays off.
      const fresh = pending && constraintRefusal(err?.code, err?.details);
      if (fresh && pending) setPending({ ...pending, result: fresh });
      setError(describeError(e).title);
    },
  });

  function toggle(kind: Kind) {
    const value = !current[kind];
    const click = ++latest.current;
    setError(null);
    setTarget({ kind, value });
    if (!value) setPending({ kind, value: false, result: null });
    else {
      setPending(null);
      preview.mutate({ kind, click });
    }
  }

  const view = pending?.result ? constraintView(pending.result) : null;
  const violators = pending?.result?.violators ?? [];
  // Row display ids for the sample (best effort; the row id stands in until they load).
  const rows = useQueries({
    queries: violators.map((v) => ({
      queryKey: qk.row(table.id, v.rowId),
      queryFn: () => platform.get<RowDetailDTO>(`/v1/tables/${table.id}/rows/${v.rowId}`),
      // Best effort: the builder may lack view access to the rows (403); then the row id stands in.
      retry: false,
      staleTime: 5 * 60_000,
    })),
  });
  const canApply = !!pending && (pending.value === false || (!!view && view.violatorCount === 0)) && !apply.isPending;

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canApply) apply.mutate();
      }}
    >
      <DialogHeader>
        <DialogTitle>Constraints</DialogTitle>
        <DialogDescription>Required and unique for {column.label}. Existing records are checked before anything changes.</DialogDescription>
      </DialogHeader>
      <div className="flex gap-2">
        <Button type="button" variant="outline" size="sm" aria-pressed={target?.kind === "required" ? target.value : column.required} onClick={() => toggle("required")}>
          Required
        </Button>
        <Button type="button" variant="outline" size="sm" aria-pressed={target?.kind === "unique" ? target.value : column.unique} disabled={!canBeUnique(column.type)} onClick={() => toggle("unique")}>
          Unique
        </Button>
      </div>
      {preview.isPending && <p className="text-sm text-muted-foreground">Checking the records…</p>}
      {pending && (
        <div className="space-y-2 rounded-md border p-3 text-sm">
          {pending.value === false ? (
            <p>
              Remove the {pending.kind} constraint from {column.label}.
            </p>
          ) : view && view.violatorCount > 0 ? (
            <>
              <p className="font-medium text-destructive">
                {pending.kind === "required"
                  ? `${countLabel(view.violatorCount, "record", "records")} ${view.violatorCount === 1 ? "has" : "have"} no value`
                  : `${countLabel(view.violatorCount, "record", "records")} ${view.violatorCount === 1 ? "shares" : "share"} a value`}
              </p>
              <ul className="max-h-40 overflow-y-auto font-mono text-xs">
                {violators.map((v, i) => (
                  <li key={v.rowId}>
                    {rows[i]?.data?.row.displayId ?? v.rowId.slice(-8)}
                    {v.value !== null && v.value !== undefined ? `: ${typeof v.value === "string" ? v.value : JSON.stringify(v.value)}` : ""}
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground">
                {pending.kind === "required" ? "Fill in these values first." : "Make these values different first."} Up to 20 are shown.
              </p>
            </>
          ) : (
            <p>No records conflict. {pending.kind === "required" ? "Make it required" : "Make it unique"}?</p>
          )}
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canApply}>
          Apply
        </Button>
      </DialogFooter>
    </form>
  );
}
